import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * The phase 2 routes that are built, in apps/api/openapi.json, against the plan they were built from,
 * docs/proposals/phase2/openapi-phase2.yaml. Both files are read as they are committed, so the code and the plan
 * cannot drift apart (`openapi.test.ts` proves the committed openapi.json is what the code gives).
 *
 * The DTOs are made from the `@nexus/shared` zod schemas, and `packages/shared/test/phase2-contract.test.ts` holds
 * those against the examples and enums of the YAML. This test closes the last step: the operation itself (its id,
 * tag and parameters) and the form of its 200 answer (types, enums, properties and which of them are required).
 * It does not compare bounds, formats or descriptions, nor what is inside GeoJSON `coordinates` or a GeoJSON
 * `boundary` (the plan names its kind in words, the code as the `type` enum).
 *
 * A task that builds a phase 2 route adds its path to BUILT.
 */
const BUILT: readonly string[] = [
  // P2-03: the modules list and the overview (ids and paths added by P2-INTEG-A).
  '/v1/projects/{projectId}/modules',
  '/v1/projects/{projectId}/overview',
  '/v1/projects/{projectId}/buildings',
  '/v1/projects/{projectId}/models',
  '/v1/projects/{projectId}/zones',
  // P2-38: the viewer token. A POST; the plan's 200 is "one of two forms", and both are in the built answer.
  '/v1/projects/{projectId}/models/{modelId}/access',
  // P2-50c: the source list for the health screen (Q691).
  '/v1/admin/integrations/sources',
  // P2-36a: the timing marks. A POST with a JSON body and a 204: the form of the body is compared instead.
  '/v1/client-timings',
];
/** In the plan, not built yet, on purpose. A path here must NOT be in openapi.json; the task that builds it moves it. */
const NOT_BUILT_YET: readonly string[] = [
  // Waits for P2-43 (ADR 0026).
  '/v1/projects/{projectId}/models/{modelId}/element-links',
];

type Json = Record<string, unknown>;
interface Doc {
  paths: Record<string, Record<string, Json>>;
  components: { schemas: Record<string, Json>; parameters?: Record<string, Json> };
}

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');
const built = JSON.parse(read('../openapi.json')) as Doc;
const plan = parse(read('../../../docs/proposals/phase2/openapi-phase2.yaml')) as Doc;

/** Follows `$ref` inside one document. */
function deref(node: unknown, doc: Doc): Json {
  let current = node as Json;
  for (let hops = 0; hops < 20 && typeof current['$ref'] === 'string'; hops += 1) {
    const [, , group, name] = (current['$ref'] as string).split('/') as [
      string,
      string,
      string,
      string,
    ];
    const found = (doc.components as Record<string, Record<string, Json> | undefined>)[group]?.[
      name
    ];
    if (found === undefined) throw new Error(`Unknown $ref ${String(current['$ref'])}`);
    current = found;
  }
  return current;
}

/** What a schema lets through, without bounds and texts. */
interface Form {
  types: string[];
  enum?: string[];
  required?: string[];
  properties?: Record<string, Form>;
  items?: Form;
}

const uniqueSorted = (values: string[]): string[] => [...new Set(values)].sort();

function merge(forms: Form[]): Form {
  const out: Form = { types: uniqueSorted(forms.flatMap((f) => f.types)) };
  const enums = forms.flatMap((f) => f.enum ?? []);
  if (enums.length > 0) out.enum = uniqueSorted(enums);
  const required = forms.flatMap((f) => f.required ?? []);
  if (required.length > 0) out.required = uniqueSorted(required);
  const names = uniqueSorted(forms.flatMap((f) => Object.keys(f.properties ?? {})));
  if (names.length > 0) {
    out.properties = Object.fromEntries(
      names.map((name) => [
        name,
        merge(
          forms.flatMap((f) => {
            const child = f.properties?.[name];
            return child ? [child] : [];
          }),
        ),
      ]),
    );
  }
  const items = forms.flatMap((f) => (f.items ? [f.items] : []));
  if (items.length > 0) out.items = merge(items);
  return out;
}

/**
 * The form of a schema. "X or null" reads the same however it is written: `type: [X, 'null']`, an `enum` that holds
 * null, or `anyOf` / `oneOf` with a null branch. The branches of a union are merged into one form.
 */
function formOf(node: unknown, doc: Doc, depth = 0): Form {
  if (depth > 30) throw new Error('The schema is too deep (a $ref loop?).');
  const schema = deref(node, doc);
  const own: Form = { types: [] };
  const type = schema['type'];
  if (Array.isArray(type)) own.types.push(...(type as string[]));
  else if (typeof type === 'string' && type !== '') own.types.push(type);

  const values: unknown[] = [];
  if (Array.isArray(schema['enum'])) values.push(...(schema['enum'] as unknown[]));
  if (schema['const'] !== undefined) values.push(schema['const']);
  if (values.length > 0) {
    if (values.includes(null)) own.types.push('null');
    const named = values.filter((v) => v !== null).map(String);
    if (named.length > 0) {
      own.enum = named;
      if (own.types.filter((t) => t !== 'null').length === 0) own.types.push('string');
    }
  }
  const properties = schema['properties'];
  if (properties !== null && typeof properties === 'object') {
    own.properties = Object.fromEntries(
      Object.entries(properties as Json).map(([name, child]) => [
        name,
        // GeoJSON coordinates are compared as "an array" only: a position is a fixed pair, which the two files
        // write in different ways (`prefixItems` with `items: false`, or `items`). The shared zod schema holds
        // their form, and the worker checks the geometry. A GeoJSON `boundary` is compared as "an object or
        // null" only: the plan names its kind in words, the code as the `type` enum of the shared schema.
        name === 'coordinates'
          ? { types: ['array'] }
          : name === 'boundary'
            ? { types: formOf(child, doc, depth + 1).types }
            : formOf(child, doc, depth + 1),
      ]),
    );
    if (!own.types.includes('object')) own.types.push('object');
  }
  if (Array.isArray(schema['required'])) own.required = schema['required'] as string[];
  const items = schema['items'];
  if (items !== null && typeof items === 'object') own.items = formOf(items, doc, depth + 1);

  const branches = [schema['anyOf'], schema['oneOf'], schema['allOf']].flatMap((list) =>
    Array.isArray(list) ? (list as unknown[]) : [],
  );
  return merge([own, ...branches.map((branch) => formOf(branch, doc, depth + 1))]);
}

/** The path and query parameters of an operation, as `path:projectId`. Headers are not part of the comparison. */
function parametersOf(operation: Json, doc: Doc): string[] {
  const list = (operation['parameters'] ?? []) as unknown[];
  return uniqueSorted(
    list
      .map((p) => deref(p, doc))
      .filter((p) => p['in'] === 'path' || p['in'] === 'query')
      .map((p) => `${String(p['in'])}:${String(p['name'])}`),
  );
}

/** The schema of an operation's JSON request body, or undefined when it has none. */
function bodySchema(operation: Json, doc: Doc): unknown {
  const body = operation['requestBody'] as Json | undefined;
  if (body === undefined) return undefined;
  const content = deref(body, doc)['content'] as Record<string, { schema?: unknown }> | undefined;
  return content?.['application/json']?.schema;
}

/** Whether an operation answers 204 with no body and has no 200. */
function noContent(operation: Json): boolean {
  const responses = operation['responses'] as Record<string, Json>;
  return responses['200'] === undefined && responses['204'] !== undefined;
}

function okSchema(operation: Json): unknown {
  const responses = operation['responses'] as Record<
    string,
    { content?: Record<string, { schema?: unknown }> }
  >;
  const schema = responses['200']?.content?.['application/json']?.schema;
  if (schema === undefined) throw new Error('No JSON 200 answer.');
  return schema;
}

describe('built phase 2 routes against docs/proposals/phase2/openapi-phase2.yaml', () => {
  it('the comparison reads "X or null" the same in every spelling', () => {
    const doc = { paths: {}, components: { schemas: {} } };
    const expected = { types: ['null', 'string'], enum: ['a', 'b'] };
    expect(formOf({ type: ['string', 'null'], enum: ['a', 'b', null] }, doc)).toEqual(expected);
    expect(
      formOf({ anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'null' }] }, doc),
    ).toEqual(expected);
    expect(formOf({ oneOf: [{ enum: ['b', 'a'] }, { type: 'null' }] }, doc)).toEqual(expected);
    expect(formOf({ const: '2d' }, doc)).toEqual(formOf({ type: 'string', const: '2d' }, doc));
    // And it does see a difference.
    expect(formOf({ type: 'string', enum: ['a'] }, doc)).not.toEqual(expected);
    expect(formOf({ type: 'object', properties: { a: { type: 'string' } } }, doc)).not.toEqual(
      formOf({ type: 'object', properties: { a: { type: 'integer' } } }, doc),
    );
  });

  it.each(BUILT)("%s: the operation and the form of its answer are the plan's", (path) => {
    const mine = built.paths[path];
    const theirs = plan.paths[path];
    expect(theirs, 'the path is in the plan').toBeDefined();
    expect(mine, 'the path is in apps/api/openapi.json').toBeDefined();
    // The same methods: nothing is built on this path that the plan does not have.
    const methods = (item: Record<string, Json> | undefined): string[] =>
      Object.keys(item ?? {}).filter((m) => ['get', 'put', 'post', 'patch', 'delete'].includes(m));
    expect(methods(mine)).toEqual(methods(theirs));

    for (const method of methods(theirs)) {
      const built1 = mine?.[method] as Json;
      const planned = theirs?.[method] as Json;
      expect(built1['operationId'], method).toBe(planned['operationId']);
      expect(built1['tags'], method).toEqual(planned['tags']);
      expect(parametersOf(built1, built), method).toEqual(parametersOf(planned, plan));
      const planBody = bodySchema(planned, plan);
      if (planBody !== undefined) {
        expect(formOf(bodySchema(built1, built), built), `${method} body`).toEqual(
          formOf(planBody, plan),
        );
      }
      if (noContent(planned)) {
        expect(noContent(built1), `${method}: 204 with no 200`).toBe(true);
        continue;
      }
      expect(formOf(okSchema(built1), built), method).toEqual(formOf(okSchema(planned), plan));
    }
  });

  it('a route that is planned and not built yet is not in apps/api/openapi.json', () => {
    for (const path of NOT_BUILT_YET) {
      expect(plan.paths[path], path).toBeDefined();
      expect(built.paths[path], path).toBeUndefined();
    }
  });
});
