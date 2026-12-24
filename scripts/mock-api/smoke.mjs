// pnpm mock:api:smoke
// Starts the mock API on a free port, calls every operation of docs/proposals/phase2/openapi-phase2.yaml
// once for each answer the file documents, checks each answer against the file, and stops the mock (P2-34).
//
// For every operation:
//   - the success answer is asked for plainly, the way the web app will call it;
//   - every other documented status is asked for with Prism's `Prefer: code=<status>` header, and every
//     named example with `Prefer: example=<name>`.
// For every answer:
//   - the status and the content type are the documented ones;
//   - a JSON body is valid against the schema of the file (JSON Schema 2020-12, with formats);
//   - where the file has an example, the body is that example (the mock serves from the examples);
//   - an answer documented without content has no body.
// It also checks the CORS answer for the web dev server and that no sign-in is asked for.
//
// Problems of the contract file that are already reported to the architect are listed in
// known-issues.json: the check (the line this script prints: `METHOD path status`, or
// `METHOD path status example=<name>` for a named example) and, in `expect`, a piece of the text of each
// problem that is expected. Such a check is printed and does not fail the run. It does fail when the
// check reports a problem that no `expect` text covers (a new problem is never hidden), and when an
// entry or one of its texts no longer matches anything (the list cannot go stale). Everything else that
// fails gives exit code 1.
//
// The script needs no network, no database and no secret, and it ends only the Prism it started.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  findFreePort,
  loadSpec,
  sortFailures,
  SPEC_RELATIVE_PATH,
  startPrism,
  STOP_SIGNALS,
  WEB_DEV_ORIGIN,
  writeServedSpec,
} from './lib.mjs';

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'options', 'head', 'trace'];
const SPEC_ID = 'https://nexus.invalid/openapi-phase2';
const verbose = process.argv.includes('--verbose');

const spec = loadSpec();
const knownIssues = JSON.parse(readFileSync(new URL('./known-issues.json', import.meta.url), 'utf8')).issues;

// ---------------------------------------------------------------------------------------------
// The file as data
// ---------------------------------------------------------------------------------------------

/** JSON pointer segment (RFC 6901). */
const seg = (key) => String(key).replaceAll('~', '~0').replaceAll('/', '~1');

/** Follows `$ref`s of the file (they are all local). Returns the value and the pointer it lives at. */
function resolve(value, pointer) {
  let current = value;
  let at = pointer;
  for (let hops = 0; current && typeof current === 'object' && '$ref' in current; hops += 1) {
    if (hops > 20) throw new Error(`$ref loop at ${pointer}`);
    const ref = current.$ref;
    if (!ref.startsWith('#/')) throw new Error(`Only local $refs are supported, found ${ref} at ${pointer}`);
    at = ref.slice(1);
    current = at
      .split('/')
      .slice(1)
      .reduce((node, key) => node?.[key.replaceAll('~1', '/').replaceAll('~0', '~')], spec);
    if (current === undefined) throw new Error(`Unresolved $ref ${ref} at ${pointer}`);
  }
  return { value: current, pointer: at };
}

const deref = (value, pointer = '') => resolve(value, pointer).value;

// OpenAPI 3.1 schemas are JSON Schema 2020-12. The whole file is registered once so that the local
// `#/components/...` references inside any schema resolve; OpenAPI's own keywords are not schema errors.
// `multipleOfPrecision`: the metre values of the file have 2 decimals (`multipleOf: 0.01`). Without it Ajv
// divides in binary and refuses valid values such as 4.35.
const ajv = new Ajv2020({
  strict: false,
  allErrors: true,
  validateSchema: false,
  multipleOfPrecision: 2,
});
addFormats(ajv);
ajv.addSchema({ ...spec, $id: SPEC_ID });
const validators = new Map();
function validatorAt(pointer) {
  if (!validators.has(pointer)) validators.set(pointer, ajv.compile({ $ref: `${SPEC_ID}#${pointer}` }));
  return validators.get(pointer);
}

/** A value that is valid for a schema: its example or default when it has one, otherwise the smallest valid value. */
function sample(schemaOrRef, depth = 0) {
  const schema = deref(schemaOrRef);
  if (schema === true || schema === undefined || depth > 12) return 'x';
  if ('example' in schema) return schema.example;
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return schema.examples[0];
  if ('default' in schema) return schema.default;
  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  if (Array.isArray(schema.allOf)) {
    return Object.assign({}, ...schema.allOf.map((part) => sample(part, depth + 1)), sampleObject(schema, depth));
  }
  const choice = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(choice)) return sample(choice[0], depth + 1);
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== 'null') : schema.type;
  switch (type ?? (schema.properties ? 'object' : 'string')) {
    case 'object':
      return sampleObject(schema, depth);
    case 'array':
      return Array.from({ length: schema.minItems ?? 0 }, () => sample(schema.items ?? true, depth + 1));
    case 'integer':
    case 'number':
      return schema.minimum ?? (schema.exclusiveMinimum !== undefined ? schema.exclusiveMinimum + 1 : 1);
    case 'boolean':
      return true;
    default:
      return sampleString(schema);
  }
}

function sampleObject(schema, depth) {
  const out = {};
  for (const name of schema.required ?? []) {
    if (schema.properties?.[name] !== undefined) out[name] = sample(schema.properties[name], depth + 1);
  }
  return out;
}

function sampleString(schema) {
  switch (schema.format) {
    case 'uuid':
      return '0193a7c2-0000-7000-8000-000000000001';
    case 'date':
      return '2027-01-14';
    case 'date-time':
      return '2027-01-14T10:00:00Z';
    case 'uri':
      return 'https://example.invalid/x';
    case 'email':
      return 'someone@example.invalid';
    default:
      return 'x'.repeat(Math.max(1, schema.minLength ?? 1));
  }
}

/** Every operation of the file, with what is needed to call it and to check each documented answer. */
function listOperations() {
  const operations = [];
  for (const [path, pathItem] of Object.entries(spec.paths ?? {})) {
    const pathPointer = `/paths/${seg(path)}`;
    for (const method of METHODS) {
      const operation = pathItem[method];
      if (!operation) continue;
      const parameters = [...(pathItem.parameters ?? []), ...(operation.parameters ?? [])].map((p) => deref(p));
      const responses = Object.entries(operation.responses ?? {}).map(([status, response]) => {
        const resolved = resolve(response, `${pathPointer}/${method}/responses/${seg(status)}`);
        return { status, content: resolved.value.content ?? {}, pointer: resolved.pointer };
      });
      operations.push({ path, method, operation, parameters, responses });
    }
  }
  return operations;
}

/** The URL and fetch options of one valid call to an operation. */
function buildRequest(baseUrl, { path, method, operation, parameters }) {
  const url = new URL(baseUrl);
  url.pathname = path.replace(/\{([^}]+)\}/g, (_, name) => {
    const parameter = parameters.find((p) => p.in === 'path' && p.name === name);
    if (!parameter) throw new Error(`Path parameter {${name}} is not declared`);
    return encodeURIComponent(String(parameter.example ?? sample(parameter.schema)));
  });
  const headers = {};
  for (const parameter of parameters.filter((p) => p.required)) {
    const value = String(parameter.example ?? sample(parameter.schema));
    if (parameter.in === 'query') url.searchParams.set(parameter.name, value);
    if (parameter.in === 'header') headers[parameter.name] = value;
  }

  let body;
  if (operation.requestBody) {
    const content = deref(operation.requestBody).content ?? {};
    const [contentType, media] = Object.entries(content)[0] ?? [];
    if (contentType === 'multipart/form-data') {
      // fetch sets the content type and its boundary itself.
      body = new FormData();
      const schema = deref(media.schema);
      for (const name of schema.required ?? []) {
        const property = deref(schema.properties[name]);
        if (property.format === 'binary') body.append(name, new Blob(['smoke']), 'smoke.csv');
        else body.append(name, String(sample(property)));
      }
    } else if (contentType?.includes('json')) {
      headers['content-type'] = contentType;
      const named = Object.values(media.examples ?? {})[0];
      body = JSON.stringify('example' in media ? media.example : named ? deref(named).value : sample(media.schema));
    } else if (contentType) {
      headers['content-type'] = contentType;
      body = new Uint8Array([1, 2, 3]);
    }
  }
  return { url, init: { method: method.toUpperCase(), headers, body } };
}

// ---------------------------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------------------------

const results = [];
function record(id, problems, note = '') {
  results.push({ id, problems, note });
  if (verbose || problems.length > 0) {
    console.log(`${problems.length === 0 ? 'ok  ' : 'FAIL'} ${id}${note ? `  (${note})` : ''}`);
    for (const problem of problems) console.log(`       ${problem}`);
  }
}

const baseType = (header) => (header ?? '').split(';')[0].trim().toLowerCase();
const isJson = (type) => type === 'application/json' || type.endsWith('+json');
const isSuccess = (status) => /^2\d\d$/.test(status);

/** One call, checked against one documented answer. `prefer` selects a status or a named example. */
async function checkAnswer(baseUrl, op, response, { prefer, exampleName } = {}) {
  const id = `${op.method.toUpperCase()} ${op.path} ${response.status}${exampleName ? ` example=${exampleName}` : ''}`;
  const problems = [];
  const notes = [];
  try {
    const { url, init } = buildRequest(baseUrl, op);
    if (prefer) init.headers.prefer = prefer;
    const answer = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    const bytes = new Uint8Array(await answer.arrayBuffer());
    const text = new TextDecoder().decode(bytes);

    if (String(answer.status) !== response.status) {
      problems.push(`status ${answer.status}, expected ${response.status}: ${text.slice(0, 300)}`);
      return record(id, problems);
    }
    const documented = Object.keys(response.content);
    if (documented.length === 0) {
      notes.push('no content');
      if (bytes.length > 0) problems.push(`the file documents no content, the mock sent ${bytes.length} bytes`);
      return record(id, problems, notes.join(', '));
    }
    const type = baseType(answer.headers.get('content-type'));
    if (!documented.includes(type)) {
      problems.push(`content type "${type}", documented: ${documented.join(', ')}`);
      return record(id, problems);
    }
    const media = response.content[type];
    if (!isJson(type)) {
      notes.push(`${type}, ${bytes.length} bytes, not schema-checked`);
      return record(id, problems, notes.join(', '));
    }

    let body;
    try {
      body = JSON.parse(text);
    } catch {
      problems.push(`the body is not JSON: ${text.slice(0, 200)}`);
      return record(id, problems);
    }
    if (media.schema === undefined) {
      problems.push('the file has no schema for this answer');
    } else {
      const validate = validatorAt(`${response.pointer}/content/${seg(type)}/schema`);
      if (!validate(body)) {
        for (const error of validate.errors.slice(0, 8)) {
          const extra = error.params && Object.keys(error.params).length > 0 ? ` ${JSON.stringify(error.params)}` : '';
          problems.push(`schema: ${error.instancePath || '/'} ${error.message}${extra}`);
        }
      }
    }
    const examples =
      'example' in media
        ? [media.example]
        : Object.entries(media.examples ?? {})
            .filter(([name]) => !exampleName || name === exampleName)
            .map(([, example]) => deref(example).value);
    if (examples.length > 0) {
      notes.push('from the example');
      if (!examples.some((example) => isDeepStrictEqual(example, body))) {
        problems.push('the body is not the example of the file');
      }
    } else {
      notes.push('made from the schema, the file has no example');
    }
  } catch (error) {
    problems.push(`request failed: ${error.message}`);
  }
  return record(id, problems, notes.join(', '));
}

async function checkCors(baseUrl, op) {
  const id = `CORS preflight from ${WEB_DEV_ORIGIN}`;
  const problems = [];
  try {
    const { url } = buildRequest(baseUrl, op);
    const answer = await fetch(url, {
      method: 'OPTIONS',
      headers: {
        origin: WEB_DEV_ORIGIN,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization,content-type,prefer',
      },
      signal: AbortSignal.timeout(30_000),
    });
    await answer.arrayBuffer();
    if (answer.status !== 204 && answer.status !== 200) problems.push(`status ${answer.status}`);
    const origin = answer.headers.get('access-control-allow-origin');
    if (origin !== WEB_DEV_ORIGIN && origin !== '*') problems.push(`access-control-allow-origin is "${origin}"`);
    const allowed = (answer.headers.get('access-control-allow-headers') ?? '').toLowerCase();
    for (const header of ['authorization', 'content-type', 'prefer']) {
      if (allowed !== '*' && !allowed.includes(header)) problems.push(`the header "${header}" is not allowed`);
    }
  } catch (error) {
    problems.push(`request failed: ${error.message}`);
  }
  record(id, problems);
}

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

const operations = listOperations();
const pathCount = Object.keys(spec.paths ?? {}).length;
if (operations.length === 0) {
  console.error(`[mock:api:smoke] ${SPEC_RELATIVE_PATH} has no operations.`);
  process.exit(1);
}

const served = writeServedSpec(spec);
// Whatever way this process ends (also process.exit and an uncaught error), the temporary copy goes.
process.on('exit', served.cleanup);
// An interrupted run (Ctrl+C, a stop request, a closed terminal, Ctrl+Break) exits at once with 130. The
// exit handlers then end Prism (lib.mjs) and remove the temporary copy; nothing is left running.
for (const signal of STOP_SIGNALS) process.on(signal, () => process.exit(130));
const port = await findFreePort();
let prismLog = '';
const prism = startPrism({ specFile: served.file, port, onOutput: (text) => (prismLog += text) });

let crashed = false;
try {
  await prism.ready;
  console.log(`[mock:api:smoke] Prism ${prism.version} on ${prism.baseUrl}, ${SPEC_RELATIVE_PATH}`);

  await checkCors(prism.baseUrl, operations[0]);
  for (const op of operations) {
    const success = op.responses.filter((r) => isSuccess(r.status)).sort((a, b) => a.status.localeCompare(b.status))[0];
    if (!success) {
      record(`${op.method.toUpperCase()} ${op.path}`, ['the file documents no 2xx answer']);
      continue;
    }
    // The plain call: no Prefer header and no Authorization header, as the web app without a sign-in.
    await checkAnswer(prism.baseUrl, op, success);
    for (const response of op.responses) {
      if (response !== success && /^\d{3}$/.test(response.status)) {
        await checkAnswer(prism.baseUrl, op, response, { prefer: `code=${response.status}` });
      }
      for (const [type, media] of Object.entries(response.content)) {
        if (!isJson(type)) continue;
        for (const exampleName of Object.keys(media.examples ?? {})) {
          const prefer = `code=${response.status}, example=${exampleName}`;
          await checkAnswer(prism.baseUrl, op, response, { prefer, exampleName });
        }
      }
    }
  }
} catch (error) {
  crashed = true;
  console.error(`[mock:api:smoke] ${error.message}`);
} finally {
  await prism.stop();
  served.cleanup();
}

// Known issues: expected failures, each one a problem of the contract file reported to the architect.
const failed = results.filter((r) => r.problems.length > 0);
const { known, unexpected, stale } = sortFailures(failed, knownIssues);
const pathsCalled = new Set(results.map((r) => r.id.split(' ')[1]).filter((p) => p?.startsWith('/')));
const missingPaths = Object.keys(spec.paths ?? {}).filter((path) => !pathsCalled.has(path));
const fromSchema = results.filter((r) => r.note.includes('made from the schema'));

console.log(
  [
    '',
    `[mock:api:smoke] paths called: ${pathCount - missingPaths.length} of ${pathCount}; operations: ${operations.length}; checks: ${results.length}`,
    `[mock:api:smoke] passed: ${results.length - failed.length}; known issues: ${known.length}; failed: ${unexpected.length}`,
    `[mock:api:smoke] answers made from the schema because the file has no example: ${fromSchema.length}`,
  ].join('\n'),
);
for (const { result, issue } of known) {
  console.log(`[mock:api:smoke] known issue: ${result.id}: ${issue.problem}`);
}
for (const result of unexpected.filter((r) => r.uncovered)) {
  console.error(`[mock:api:smoke] ${result.id} is a known issue, but known-issues.json does not expect: ${result.uncovered.join(' | ')}`);
}
for (const message of stale) console.error(`[mock:api:smoke] known-issues.json: ${message}`);
for (const path of missingPaths) console.error(`[mock:api:smoke] not called: ${path}`);

const ok = !crashed && unexpected.length === 0 && stale.length === 0 && missingPaths.length === 0;
if (crashed && prismLog) console.error(`\n--- Prism log ---\n${prismLog}`);
console.log(ok ? '[mock:api:smoke] OK' : '[mock:api:smoke] FAILED');
process.exit(ok ? 0 : 1);
