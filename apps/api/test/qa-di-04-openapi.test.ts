import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createFixture,
  type Fixture,
  HOUR,
  type Injected,
  NO_SUCH,
  type UserKey,
} from './helpers/data-issues-fixture.js';
import { A } from './qa-di-04-fixture.js';

/**
 * QA DI-04: the committed contract of the four recipient endpoints, and real answers of the running API checked against
 * that contract (not against the zod schemas the API itself uses). Read from the committed files (git show HEAD:...).
 */
const committed = (path: string): string =>
  execFileSync('git', ['show', `HEAD:${path}`], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });

interface Schema {
  $ref?: string;
  type?: string;
  enum?: unknown[];
  const?: unknown;
  anyOf?: Schema[];
  allOf?: Schema[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: unknown;
  items?: Schema;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  [other: string]: unknown;
}
interface Op {
  security?: unknown[];
  parameters?: { name: string; in: string; required?: boolean; schema: Schema }[];
  requestBody?: { required?: boolean; content: Record<string, { schema: Schema }> };
  responses: Record<string, { content?: Record<string, { schema: Schema }> }>;
}
const doc = JSON.parse(committed('apps/api/openapi.json')) as {
  paths: Record<string, Record<string, Op>>;
  components: { schemas: Record<string, Schema> };
};
const op = (path: string, method: string): Op => {
  const found = doc.paths[path]?.[method];
  if (!found) throw new Error(`${method} ${path} is not in openapi.json`);
  return found;
};

const KNOWN = new Set(
  (
    '$ref type enum const anyOf allOf properties required additionalProperties items pattern minLength maxLength ' +
    'minimum maximum description format default'
  ).split(' '),
);

/** Where `value` does not match `schema`. A key the contract does not name, or a keyword unknown here, is an error. */
function mismatches(value: unknown, schema: Schema, at = '$'): string[] {
  const unknown = Object.keys(schema).filter((k) => !KNOWN.has(k));
  if (unknown.length > 0) return [`${at}: this test does not know ${unknown.join(', ')}`];
  if (schema.$ref !== undefined) {
    const target = doc.components.schemas[schema.$ref.replace('#/components/schemas/', '')];
    return target ? mismatches(value, target, at) : [`${at}: no schema ${schema.$ref}`];
  }
  const out: string[] = [];
  if (schema.anyOf && !schema.anyOf.some((s) => mismatches(value, s, at).length === 0)) {
    out.push(`${at}: none of anyOf (${JSON.stringify(value)})`);
  }
  for (const s of schema.allOf ?? []) out.push(...mismatches(value, s, at));
  if (schema.enum && !schema.enum.includes(value)) out.push(`${at}: not in enum`);
  if ('const' in schema && schema.const !== value) out.push(`${at}: not the const`);
  const type =
    value === null
      ? 'null'
      : Array.isArray(value)
        ? 'array'
        : Number.isInteger(value)
          ? 'integer'
          : typeof value;
  if (
    schema.type !== undefined &&
    schema.type !== type &&
    !(schema.type === 'number' && type === 'integer')
  ) {
    return [...out, `${at}: ${type}, not ${schema.type}`];
  }
  if (typeof value === 'string') {
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) {
      out.push(`${at}: pattern`);
    }
    if (value.length < (schema.minLength ?? 0)) out.push(`${at}: too short`);
    if (value.length > (schema.maxLength ?? Infinity)) out.push(`${at}: too long`);
  }
  if (typeof value === 'number') {
    if (value < (schema.minimum ?? -Infinity)) out.push(`${at}: below minimum`);
    if (value > (schema.maximum ?? Infinity)) out.push(`${at}: above maximum`);
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((v, i) => out.push(...mismatches(v, schema.items as Schema, `${at}[${i}]`)));
  }
  if (type === 'object' && schema.properties) {
    const o = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in o)) out.push(`${at}.${key}: missing`);
    for (const [key, v] of Object.entries(o)) {
      const s = schema.properties[key];
      if (s) out.push(...mismatches(v, s, `${at}.${key}`));
      else if (schema.additionalProperties === false) out.push(`${at}.${key}: not in the contract`);
    }
  }
  return out;
}

describe('QA DI-04: the committed OpenAPI contract', () => {
  const LIST = op('/v1/data-issues', 'get');
  const COUNT = op('/v1/data-issues/unread-count', 'get');
  const READ = op('/v1/data-issues/read', 'post');
  const PATCH = op('/v1/data-issues/{id}', 'patch');
  const params = (o: Op): string[] =>
    (o.parameters ?? []).map((p) => `${p.in}:${p.name}${p.required ? '!' : ''}`).sort();

  it('declares exactly the documented parameters and statuses, behind a token', () => {
    expect(params(LIST)).toEqual(
      ['assetId', 'cursor', 'from', 'limit', 'projectId', 'status', 'to', 'unread'].map(
        (n) => `query:${n}`,
      ),
    );
    expect(params(COUNT)).toEqual(['query:projectId']);
    expect(params(READ)).toEqual([]);
    expect(params(PATCH)).toEqual(['path:id!']);
    const reads = ['200', '401', '403', '404', '422'];
    const writes = ['200', '401', '403', '404', '409', '422'];
    expect(Object.keys(LIST.responses).sort()).toEqual(reads);
    expect(Object.keys(COUNT.responses).sort()).toEqual(reads);
    expect(Object.keys(READ.responses).sort()).toEqual(writes);
    expect(Object.keys(PATCH.responses).sort()).toEqual(writes);
    for (const o of [LIST, COUNT, READ, PATCH]) expect(o.security).toEqual([{ entra: [] }]);
    const status = LIST.parameters?.find((p) => p.name === 'status')?.schema;
    expect(status).toMatchObject({ enum: ['open', 'resolved', 'all'], default: 'open' });
    expect(LIST.parameters?.find((p) => p.name === 'limit')?.schema).toMatchObject({
      minimum: 1,
      maximum: 100,
      default: 50,
    });
  });

  it('the request bodies are closed objects without a server-set field', () => {
    for (const [o, keys] of [
      [READ, ['all', 'ids', 'projectId']],
      [PATCH, ['note', 'status']],
    ] as const) {
      const schema = o.requestBody?.content['application/json']?.schema as Schema;
      const body = doc.components.schemas[schema.$ref?.split('/').pop() ?? ''];
      expect(o.requestBody?.required).toBe(true);
      expect(Object.keys(body?.properties ?? {}).sort()).toEqual(keys);
      expect(body?.additionalProperties).toBe(false);
    }
  });

  it('the committed web client knows the four endpoints', () => {
    const web = committed('apps/web/src/api/schema.d.ts');
    for (const path of ['', '/unread-count', '/read', '/{id}']) {
      expect(web).toContain(`"/v1/data-issues${path}"`);
    }
  });

  it('the checker itself sees a wrong answer', () => {
    const count = COUNT.responses['200']?.content?.['application/json']?.schema as Schema;
    expect(mismatches({ count: 3, capped: false, windowDays: 30 }, count)).toEqual([]);
    expect(mismatches({ count: 101, capped: false, windowDays: 30 }, count)).toHaveLength(1);
    expect(mismatches({ count: '3', capped: false, windowDays: 30 }, count)).toHaveLength(1);
    expect(mismatches({ count: 3, windowDays: 30 }, count)).toHaveLength(1);
    expect(mismatches({ count: 3, capped: false, windowDays: 30, total: 9 }, count)).toHaveLength(
      1,
    );
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA DI-04: real answers match the contract (PostgreSQL)',
  () => {
    let f: Fixture;
    const r: Record<string, string> = {};

    beforeAll(async () => {
      f = await createFixture();
      const reporter = await f.addUser('QA reporter');
      const asset = await f.addAsset(A, 'DG contract');
      await f.admin.query(
        `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name)
         VALUES ('datoms', 'DG Set', 'qa_named', 'Frequency')`,
      );
      const add = async (name: string, parameterKey: string | null, hours: number) => {
        r[name] = await f.addReport({
          project: A,
          asset: parameterKey === null ? null : asset,
          parameterKey,
          by: reporter,
          at: new Date(Date.now() - hours * HOUR),
        });
      };
      await add('plain', null, 1);
      await add('named', 'qa_named', 2);
      await add('unnamed', 'qa_unnamed', 3);
      await f.admin.query(
        `UPDATE events.data_issue SET data_from = now() - interval '2 days', data_to = now() - interval '1 day'
          WHERE id = $1`,
        [r['named']],
      );
      await add('resolved', null, 4);
      await f.admin.query(
        `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2, resolution_note = 'Done' WHERE id = $1`,
        [r['resolved'], f.userIds['leadership']],
      );
      // People without a name: null, never a guess.
      await add('nameless', null, 5);
      await f.admin.query(
        `UPDATE events.data_issue SET reported_by = $2, status = 'resolved', resolved_by = $2 WHERE id = $1`,
        [r['nameless'], await f.addUser('Nameless')],
      );
      await f.admin.query(
        `UPDATE access.app_user SET display_name = NULL WHERE display_name = 'Nameless'`,
      );
    }, 180_000);
    afterAll(async () => {
      await f?.close();
    });

    const check = (res: Injected, path: string, method: string, status: number): void => {
      expect(res.statusCode, res.body).toBe(status);
      const type = status === 200 ? 'application/json' : 'application/problem+json';
      expect(res.headers['content-type']).toContain(type);
      const schema = op(path, method).responses[String(status)]?.content?.[type]?.schema;
      expect(schema, `${method} ${path} ${status} is declared`).toBeDefined();
      expect(mismatches(res.json(), schema as Schema)).toEqual([]);
    };

    it('200: the list with every kind of item, a page with a cursor, the count, mark read and PATCH', async () => {
      const all = await f.req('GET', '/v1/data-issues?status=all', 'project_manager');
      check(all, '/v1/data-issues', 'get', 200);
      const items = all.json<{ items: Record<string, unknown>[] }>().items;
      expect(items).toHaveLength(5);
      const by = (name: string) => items.find((i) => i['id'] === r[name]);
      expect(by('plain')).toMatchObject({ asset: null, parameter: null, dataFrom: null });
      expect(by('named')?.['parameter']).toEqual({ key: 'qa_named', displayName: 'Frequency' });
      expect(by('named')?.['dataTo']).toEqual(expect.any(String));
      expect(by('unnamed')?.['parameter']).toEqual({ key: 'qa_unnamed', displayName: null });
      expect(by('nameless')).toMatchObject({
        reporter: { displayName: null },
        resolvedBy: { displayName: null },
      });
      const one = await f.req('GET', '/v1/data-issues?status=all&limit=1', 'project_manager');
      check(one, '/v1/data-issues', 'get', 200);
      expect(one.json<{ nextCursor: unknown }>().nextCursor).toEqual(expect.any(String));

      const count = await f.req('GET', '/v1/data-issues/unread-count', 'project_manager');
      check(count, '/v1/data-issues/unread-count', 'get', 200);
      for (const body of [{ ids: [r['plain']] }, { all: true }]) {
        const res = await f.req('POST', '/v1/data-issues/read', 'project_manager', body);
        check(res, '/v1/data-issues/read', 'post', 200);
      }
      for (const body of [{ status: 'resolved', note: 'Checked' }, { status: 'open' }]) {
        const res = await f.req('PATCH', `/v1/data-issues/${r['named']}`, 'admin', body);
        check(res, '/v1/data-issues/{id}', 'patch', 200);
      }
    });

    it('401, 403, 404 and 422 of every endpoint are declared problem bodies', async () => {
      const cases: [string, 'GET' | 'POST' | 'PATCH', string, unknown, string, unknown][] = [
        [
          '/v1/data-issues',
          'GET',
          `/v1/data-issues?projectId=${NO_SUCH}`,
          undefined,
          '/v1/data-issues?x=1',
          undefined,
        ],
        [
          '/v1/data-issues/unread-count',
          'GET',
          `/v1/data-issues/unread-count?projectId=${NO_SUCH}`,
          undefined,
          '/v1/data-issues/unread-count?x=1',
          undefined,
        ],
        [
          '/v1/data-issues/read',
          'POST',
          '/v1/data-issues/read',
          { all: true, projectId: NO_SUCH },
          '/v1/data-issues/read',
          {},
        ],
        [
          '/v1/data-issues/{id}',
          'PATCH',
          `/v1/data-issues/${NO_SUCH}`,
          { status: 'open' },
          `/v1/data-issues/${NO_SUCH}`,
          {},
        ],
      ];
      for (const [path, method, missing, missingBody, bad, badBody] of cases) {
        const m = method.toLowerCase();
        const send = (user: UserKey | null, url: string, body: unknown) =>
          f.req(method, url, user, body);
        check(await send(null, missing, missingBody), path, m, 401);
        check(await send('viewer', missing, missingBody), path, m, 403);
        check(await send('site_user', missing, missingBody), path, m, 403);
        check(await send('project_manager', missing, missingBody), path, m, 404);
        check(await send('project_manager', bad, badBody), path, m, 422);
      }
    });

    it('409: a held report answers the declared data_busy body on PATCH and mark read', async () => {
      const id = r['plain'] as string;
      const other = f.userIds['leadership'];
      await f.admin.query('BEGIN');
      try {
        await f.admin.query('SELECT 1 FROM events.data_issue WHERE id = $1 FOR UPDATE', [id]);
        const patch = await f.req('PATCH', `/v1/data-issues/${id}`, 'admin', {
          status: 'resolved',
        });
        check(patch, '/v1/data-issues/{id}', 'patch', 409);
        // The same read row inserted, not committed, by another session of the same user.
        await f.admin.query(
          'INSERT INTO events.data_issue_read (user_id, data_issue_id) VALUES ($1, $2)',
          [other, id],
        );
        const read = await f.req('POST', '/v1/data-issues/read', 'leadership', { ids: [id] });
        check(read, '/v1/data-issues/read', 'post', 409);
      } finally {
        await f.admin.query('ROLLBACK');
      }
      const again = await f.req('POST', '/v1/data-issues/read', 'leadership', { ids: [id] });
      expect(again.json()).toEqual({ marked: 1, more: false });
    });
  },
);
