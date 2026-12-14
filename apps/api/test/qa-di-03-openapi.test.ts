import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * QA DI-03: the committed contract of POST /v1/data-issues and GET /v1/data-issues/mine. The create handler answers
 * through @Res() (two success statuses), so its responses are declared by hand: this pins them. Read from the committed
 * files (git show HEAD:...), which is what CI's "OpenAPI and generated client are up to date" step diffs against.
 */
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const committed = (path: string): string =>
  execFileSync('git', ['show', `HEAD:${path}`], {
    cwd: repo,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });

interface Op {
  security?: unknown[];
  parameters?: { name: string; in: string; required?: boolean }[];
  requestBody?: { required?: boolean; content: Record<string, { schema: { $ref?: string } }> };
  responses: Record<
    string,
    {
      headers?: Record<string, { schema?: { type?: string } }>;
      content?: Record<string, { schema: Record<string, unknown> }>;
    }
  >;
}
interface Doc {
  paths: Record<string, Record<string, Op>>;
  components: {
    schemas: Record<
      string,
      { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: unknown }
    >;
  };
}

const doc = JSON.parse(committed('apps/api/openapi.json')) as Doc;
const create = doc.paths['/v1/data-issues']?.['post'];
const mine = doc.paths['/v1/data-issues/mine']?.['get'];

describe('QA DI-03: OpenAPI contract', () => {
  it('the working copy equals the committed apps/api/openapi.json (nothing left to commit after a build)', () => {
    const working = readFileSync(
      fileURLToPath(new URL('../openapi.json', import.meta.url)),
      'utf8',
    );
    expect(JSON.parse(working)).toEqual(doc);
  });

  it('POST declares 201 and 200 (same body), 404, 409 data_busy, 422 and 429 with Retry-After and its code', () => {
    expect(create).toBeDefined();
    const r = create?.responses ?? {};
    expect(Object.keys(r).sort()).toEqual(['200', '201', '401', '403', '404', '409', '422', '429']);
    const ok = r['200']?.content?.['application/json']?.schema;
    expect(ok).toEqual({ $ref: '#/components/schemas/CreateDataIssueResponseDto_Output' });
    expect(r['201']?.content?.['application/json']?.schema).toEqual(ok);
    const out = doc.components.schemas['CreateDataIssueResponseDto_Output'];
    expect(Object.keys(out?.properties ?? {}).sort()).toEqual(['id', 'reportedAt', 'status']);
    expect(r['429']?.headers?.['Retry-After']?.schema?.type).toBe('integer');
    const t429 = JSON.stringify(r['429']?.content?.['application/problem+json']?.schema);
    expect(t429).toContain('"data_issue_rate_limited"');
    expect(JSON.stringify(r['409'])).toContain('"data_busy"');
    expect(JSON.stringify(r['404'])).toContain('ProblemDetails');
    expect(create?.security).toEqual([{ entra: [] }]);
    expect(create?.requestBody?.required).toBe(true);
  });

  it('the request body is strict and names no server-set field', () => {
    const body = doc.components.schemas['CreateDataIssueBodyDto'];
    expect(Object.keys(body?.properties ?? {}).sort()).toEqual([
      'assetId',
      'context',
      'dataFrom',
      'dataTo',
      'description',
      'parameterKey',
      'projectId',
    ]);
    expect(body?.required?.sort()).toEqual(['context', 'description', 'projectId']);
    expect(body?.additionalProperties).toBe(false);
  });

  it('GET mine declares its query and 200 page; items never name the reporter or the resolver', () => {
    expect(mine).toBeDefined();
    expect((mine?.parameters ?? []).map((p) => `${p.in}:${p.name}`).sort()).toEqual([
      'query:cursor',
      'query:from',
      'query:limit',
      'query:to',
    ]);
    expect(Object.keys(mine?.responses ?? {}).sort()).toEqual(['200', '401', '403', '422']);
    expect(mine?.security).toEqual([{ entra: [] }]);
    const page = JSON.stringify(
      Object.entries(doc.components.schemas).filter(([k]) => k.startsWith('MyDataIssue')),
    );
    expect(page).not.toMatch(/"(reporter|reportedBy|resolvedBy|resolver)"/);
    expect(page).toContain('resolutionNote');
  });

  it('the committed web client knows both paths and the new problem code', () => {
    const web = committed('apps/web/src/api/schema.d.ts');
    expect(web).toContain('"/v1/data-issues"');
    expect(web).toContain('"/v1/data-issues/mine"');
    expect(web).toContain('"data_issue_rate_limited"');
  });
});
