import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PROBLEM_CODES } from '@nexus/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { registeredSchemas } from '../src/common/http/dto.js';
import { mountDocs } from '../src/openapi/setup.js';
import { createTestApp, nullableKindsSchema, type TestApp } from './helpers/auth.js';

const apps: TestApp[] = [];
async function appFor(appEnv: string, withTestRoutes = false): Promise<TestApp> {
  const t = await createTestApp({
    withTestRoutes,
    docs: true,
    env: { APP_ENV: appEnv, CORS_ALLOWED_ORIGINS: 'https://nexus.example' },
  });
  apps.push(t);
  return t;
}
afterAll(async () => {
  for (const t of apps) await t.app.close();
});

describe('/docs and /openapi.json by APP_ENV', () => {
  it.each(['local', 'dev'])('are served without a token when APP_ENV=%s', async (env) => {
    const t = await appFor(env);
    const ui = await t.get('/docs');
    expect(ui.statusCode).toBe(200);
    expect(ui.headers['content-type']).toContain('text/html');
    const spec = await t.get('/openapi.json');
    expect(spec.statusCode).toBe(200);
    expect(spec.json<{ openapi: string }>().openapi).toBe('3.1.0');
  });

  it('serves no /docs-yaml', async () => {
    const t = await appFor('local');
    expect((await t.get('/docs-yaml')).statusCode).toBe(404);
  });

  it('are not mounted when APP_ENV=prod (404 problem+json)', async () => {
    const t = await appFor('prod');
    for (const url of ['/docs', '/docs/', '/openapi.json']) {
      const res = await t.get(url);
      expect(res.statusCode, url).toBe(404);
      expect(res.headers['content-type']).toContain('application/problem+json');
    }
  });
});

it('mounts docs only for an allow-list of environments', () => {
  const noApp = {} as never;
  expect(mountDocs(noApp, 'prod')).toBe(false);
  expect(mountDocs(noApp, 'staging' as never)).toBe(false);
});

describe('the /v1 prefix', () => {
  it('puts routes under /v1 but keeps /health, /docs and /openapi.json outside it', async () => {
    const t = await appFor('local', true);
    expect((await t.get('/health/live')).statusCode).toBe(200);
    expect((await t.get('/v1/health/live')).statusCode).toBe(404);
    expect((await t.get('/docs')).statusCode).toBe(200);
    expect((await t.get('/v1/docs')).statusCode).toBe(404);
    expect((await t.get('/v1/openapi.json')).statusCode).toBe(404);
    // An unprefixed API route does not exist.
    expect((await t.get('/test-auth/public')).statusCode).toBe(404);
    expect((await t.get('/v1/test-auth/public')).statusCode).toBe(200);
  });
});

describe('the OpenAPI document', () => {
  it('registers ProblemDetails and documents it on the routes it can happen on', async () => {
    const t = await appFor('local', true);
    const doc = (await t.get('/openapi.json')).json<{
      components: { schemas: Record<string, unknown>; securitySchemes: Record<string, unknown> };
      paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
    }>();
    expect(doc.components.schemas['ProblemDetails']).toBeDefined();
    expect(doc.components.securitySchemes['entra']).toBeDefined();
    const ref = {
      content: {
        'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
      },
    };
    const asset = doc.paths['/v1/test-auth/asset']?.['get']?.responses;
    expect(asset?.['401']).toMatchObject(ref);
    expect(asset?.['403']).toMatchObject(ref);
    expect(
      doc.paths['/v1/test-auth/projects/{projectId}']?.['get']?.responses['404'],
    ).toMatchObject(ref);
    expect(doc.paths['/v1/test-auth/echo']?.['post']?.responses['422']).toMatchObject(ref);
    // The @Public health route needs no token, so it documents no 401.
    expect(doc.paths['/health/live']?.['get']?.responses['401']).toBeUndefined();
  });

  type Schema = Record<string, unknown>;
  const schemasOf = (doc: unknown): Record<string, Schema> =>
    (doc as { components: { schemas: Record<string, Schema> } }).components.schemas;
  const typesOf = (s: Schema | undefined): string[] => {
    if (!s) return [];
    const own = Array.isArray(s['type'])
      ? (s['type'] as string[])
      : s['type']
        ? [s['type'] as string]
        : [];
    const any = ((s['anyOf'] as Schema[] | undefined) ?? []).flatMap((b) => typesOf(b));
    return [...own, ...any];
  };

  it('describes /v1/me name and email as string or null (not an array)', async () => {
    const t = await appFor('local');
    const me = schemasOf((await t.get('/openapi.json')).json())['MeResponseDto_Output'] as {
      properties: Record<string, Schema>;
    };
    for (const field of ['name', 'email']) {
      const types = typesOf(me.properties[field]);
      expect(types, field).toContain('string');
      expect(types, field).toContain('null');
      expect(types, field).not.toContain('array');
    }
  });

  it('renders every nullable scalar as its type plus null, never as an array', async () => {
    const t = await appFor('local', true);
    const schemas = schemasOf((await t.get('/openapi.json')).json());
    const dto = schemas['NullableKindsDto_Output'] as { properties: Record<string, Schema> };
    const expected: Record<string, string> = {
      text: 'string',
      id: 'string',
      bounded: 'string',
      count: 'integer',
      ratio: 'number',
      flag: 'boolean',
      kind: 'string',
    };
    for (const [field, type] of Object.entries(expected)) {
      const types = typesOf(dto.properties[field]);
      expect(types, field).toEqual(expect.arrayContaining([type, 'null']));
      expect(types, field).not.toContain('array');
    }
    // Value constraints stay on the non-null branch.
    expect(JSON.stringify(dto.properties['bounded'])).toContain('"maxLength":5');
    expect(JSON.stringify(dto.properties['kind'])).toContain('"enum":["a","b"]');
    // A real array stays an array, and a nullable array is an array or null.
    expect(dto.properties['list']?.['type']).toBe('array');
    expect(typesOf(dto.properties['maybeList'])).toEqual(expect.arrayContaining(['array', 'null']));
  });

  it('keeps every nullable property of every DTO nullable in the document', async () => {
    const t = await appFor('local', true);
    const docSchemas = Object.values(schemasOf((await t.get('/openapi.json')).json()));
    expect(registeredSchemas).toContain(nullableKindsSchema);
    for (const schema of registeredSchemas) {
      const json = z.toJSONSchema(schema, { io: 'output' }) as {
        properties?: Record<string, { type?: unknown }>;
      };
      const nullable = Object.entries(json.properties ?? {}).filter(
        ([, p]) => Array.isArray(p.type) && p.type.includes('null'),
      );
      if (nullable.length === 0) continue;
      const names = Object.keys(json.properties ?? {})
        .sort()
        .join();
      const component = docSchemas.find(
        (c) =>
          Object.keys((c['properties'] as object | undefined) ?? {})
            .sort()
            .join() === names,
      ) as { properties: Record<string, Schema> } | undefined;
      expect(component, `component for ${names}`).toBeDefined();
      for (const [field] of nullable) {
        const types = typesOf(component?.properties[field]);
        expect(types, field).toContain('null');
      }
    }
  });

  it('fails when a DTO has a nullable property below the top level (createDto only rewrites top-level ones)', () => {
    // Nested properties are not passed through swagger's array-type handling, so they keep the
    // zod form type: ["x","null"], which is valid OpenAPI 3.1. If a DTO gets one, check how it is
    // rendered, then extend nullableTypesToAnyOf (common/http/dto.ts) and update this test.
    const nested: string[] = [];
    const walk = (node: unknown, path: string, depth: number): void => {
      if (Array.isArray(node)) return node.forEach((n, i) => walk(n, `${path}[${i}]`, depth));
      if (typeof node !== 'object' || node === null) return;
      const o = node as Record<string, unknown>;
      if (depth > 1 && Array.isArray(o['type']) && o['type'].includes('null')) nested.push(path);
      for (const [k, v] of Object.entries(o)) {
        if (k === 'properties' && typeof v === 'object' && v !== null) {
          for (const [pk, pv] of Object.entries(v)) walk(pv, `${path}.${pk}`, depth + 1);
        } else if (k === 'items' || k === 'anyOf' || k === 'allOf' || k === 'oneOf') {
          walk(v, `${path}.${k}`, depth + 1);
        }
      }
    };
    for (const schema of registeredSchemas)
      walk(z.toJSONSchema(schema, { io: 'output' }), 'root', 0);
    expect(nested).toEqual([]);
  });

  it('matches the committed apps/api/openapi.json (run pnpm build to refresh it)', async () => {
    const t = await appFor('local');
    const live: unknown = (await t.get('/openapi.json')).json();
    const file: unknown = JSON.parse(
      readFileSync(fileURLToPath(new URL('../openapi.json', import.meta.url)), 'utf8'),
    );
    expect(live).toEqual(file);
  });

  it('declares a coded 409 on every admin write, with data_busy, and the codes come from PROBLEM_CODES', async () => {
    const t = await appFor('local');
    const doc = (await t.get('/openapi.json')).json<{
      paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
    }>();
    const codesOf = (response: unknown): { codes: string[]; required: boolean } | null => {
      const schema = (
        response as { content?: Record<string, { schema?: { allOf?: unknown[] } }> } | undefined
      )?.content?.['application/problem+json']?.schema;
      const own = schema?.allOf?.[1] as
        { properties?: { code?: { enum?: string[] } }; required?: string[] } | undefined;
      const codes = own?.properties?.code?.enum;
      return codes ? { codes, required: own?.required?.includes('code') === true } : null;
    };
    const writes: string[] = [];
    for (const [path, item] of Object.entries(doc.paths)) {
      if (!path.startsWith('/v1/admin/')) continue;
      for (const [method, op] of Object.entries(item)) {
        if (method === 'get') continue;
        writes.push(`${method} ${path}`);
        const c409 = codesOf(op.responses['409']);
        expect(c409, `${method} ${path}`).not.toBeNull();
        expect(c409?.required, `${method} ${path}`).toBe(true);
        expect(c409?.codes, `${method} ${path}`).toContain('data_busy');
        for (const code of c409?.codes ?? []) expect(PROBLEM_CODES).toContain(code);
        const c422 = codesOf(op.responses['422']);
        if (c422) {
          // Validation failures have no code: on a 422 the code is optional.
          expect(c422.required, `${method} ${path}`).toBe(false);
          for (const code of c422.codes) expect(PROBLEM_CODES).toContain(code);
        }
      }
    }
    expect(writes).toHaveLength(17);
    // The link-todo confirm lists its cases.
    const confirm = codesOf(
      doc.paths['/v1/admin/link-todo/{id}/confirm']?.['post']?.responses['409'],
    );
    expect(confirm?.codes).toEqual(
      expect.arrayContaining([
        'link_todo_not_open',
        'link_todo_no_suggestion',
        'project_retired',
        'link_todo_suggestion_stale',
        'source_already_linked',
      ]),
    );
    expect(
      codesOf(doc.paths['/v1/admin/link-todo/{id}/confirm']?.['post']?.responses['422'])?.codes,
    ).toEqual(['link_todo_not_site', 'source_system_unavailable', 'source_system_not_linkable']);
  });
});
