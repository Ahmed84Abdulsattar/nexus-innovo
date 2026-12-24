// pnpm mock:api:test (node --test). The safety rules of the mock API (P2-34): which ports it may bind,
// where it may start, that the served copy asks for no sign-in, and how known issues are matched.
// No Prism is started and no port is bound.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_PORT,
  HOST,
  prismArgs,
  refusalReason,
  reservedPortReason,
  resolvePort,
  sortFailures,
  STOP_SIGNALS,
  writeServedSpec,
} from './lib.mjs';

test('the default port is 4010, on the loopback address, and is not reserved', () => {
  assert.equal(DEFAULT_PORT, 4010);
  assert.equal(HOST, '127.0.0.1');
  assert.equal(reservedPortReason(DEFAULT_PORT), undefined);
  assert.equal(resolvePort(undefined), 4010);
  assert.equal(resolvePort(''), 4010);
});

test('a free port in the allowed range is accepted', () => {
  for (const port of ['1024', '4010', '4020', '5670', '5674', '65535']) {
    assert.equal(resolvePort(port), Number(port));
  }
});

test('the ports of the API, the web dev server, PostgreSQL and the QA runs are refused', () => {
  for (const port of [3000, 5173, 5432, 5671, 5672, 5673]) {
    assert.equal(typeof reservedPortReason(port), 'string', `port ${port}`);
    assert.throws(() => resolvePort(String(port)), /is reserved for/, `port ${port}`);
  }
  assert.match(reservedPortReason(3000), /API/);
  assert.match(reservedPortReason(5173), /web dev server/);
  assert.match(reservedPortReason(5432), /PostgreSQL/);
  for (const port of [2999, 3001, 5172, 5174, 5431, 5433, 5670, 5674]) {
    assert.equal(reservedPortReason(port), undefined, `port ${port}`);
  }
});

test('a port outside 1024 to 65535 or not a number is refused', () => {
  for (const port of ['1023', '0', '80', '65536', '99999']) {
    assert.throws(() => resolvePort(port), /between 1024 and 65535/, `port ${port}`);
  }
  for (const port of ['abc', '-1', '4010x', '40.10', ' 4010', '0x1000', '123456']) {
    assert.throws(() => resolvePort(port), /must be a port number/, `port "${port}"`);
  }
});

test('the mock starts only on a developer machine', () => {
  assert.equal(refusalReason({}), undefined);
  assert.equal(refusalReason({ APP_ENV: 'local' }), undefined);
  assert.equal(refusalReason({ APP_ENV: '', NODE_ENV: 'development' }), undefined);
  assert.equal(refusalReason({ NODE_ENV: 'test' }), undefined);
  assert.match(refusalReason({ APP_ENV: 'dev' }), /APP_ENV/);
  assert.match(refusalReason({ APP_ENV: 'prod' }), /APP_ENV/);
  assert.match(refusalReason({ APP_ENV: 'anything-else' }), /APP_ENV/);
  assert.match(refusalReason({ NODE_ENV: 'production' }), /NODE_ENV/);
  assert.match(refusalReason({ APP_ENV: 'local', NODE_ENV: 'production' }), /NODE_ENV/);
});

test('Prism is started on the loopback address, with CORS, as one process', () => {
  const args = prismArgs({ specFile: '/tmp/spec.json', port: 4010 });
  assert.deepEqual(args.slice(0, 2), ['mock', '/tmp/spec.json']);
  assert.equal(args[args.indexOf('--host') + 1], '127.0.0.1');
  assert.equal(args[args.indexOf('--port') + 1], '4010');
  assert.ok(args.includes('--cors'));
  assert.ok(args.includes('--multiprocess=false'));
  assert.equal(args.filter((arg) => arg.startsWith('--host')).length, 1);
  assert.equal(args.filter((arg) => arg.startsWith('--multiprocess')).length, 1);
  assert.ok(!args.includes('0.0.0.0') && !args.includes('::'));
});

test('an interrupt, a stop request, a closed terminal and Ctrl+Break all end the scripts', () => {
  assert.deepEqual(STOP_SIGNALS, ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']);
});

test('the served copy has no security requirement, changes nothing else, and is removed again', () => {
  const spec = {
    openapi: '3.1.0',
    security: [{ entra: [] }],
    paths: {
      '/v1/a': { parameters: [{ name: 'x', in: 'query' }], get: { security: [{ other: [] }], responses: { 200: { description: 'ok' } } } },
      '/v1/b': { post: { responses: { 204: { description: 'done' } } } },
    },
    components: { securitySchemes: { entra: { type: 'http', scheme: 'bearer' } } },
  };
  const before = structuredClone(spec);
  const served = writeServedSpec(spec);
  try {
    const copy = JSON.parse(readFileSync(served.file, 'utf8'));
    assert.equal(copy.security, undefined);
    assert.equal(copy.paths['/v1/a'].get.security, undefined);
    const expected = structuredClone(before);
    delete expected.security;
    delete expected.paths['/v1/a'].get.security;
    assert.deepEqual(copy, JSON.parse(JSON.stringify(expected)));
    assert.deepEqual(spec, before, 'the argument is not changed');
  } finally {
    served.cleanup();
  }
  assert.equal(existsSync(dirname(served.file)), false);
  served.cleanup(); // a second call (the exit handler after a normal stop) is harmless
});

test('a known issue covers only the problems it expects', () => {
  const failed = [
    { id: 'GET /v1/a 200', problems: ['schema: /x must be string', 'schema: /y must be integer'] },
    { id: 'GET /v1/b 200', problems: ['schema: /x must be string', 'the body is not the example of the file'] },
    { id: 'GET /v1/c 200', problems: ['status 500, expected 200'] },
  ];
  const issues = [
    { check: 'GET /v1/a 200', problem: 'reported', expect: ['/x must be string', '/y must be integer'] },
    { check: 'GET /v1/b 200', problem: 'reported', expect: ['/x must be string'] },
  ];
  const { known, unexpected, stale } = sortFailures(failed, issues);
  assert.deepEqual(known.map((entry) => entry.result.id), ['GET /v1/a 200']);
  assert.deepEqual(unexpected.map((result) => result.id), ['GET /v1/b 200', 'GET /v1/c 200']);
  assert.deepEqual(unexpected[0].uncovered, ['the body is not the example of the file']);
  assert.equal(unexpected[1].uncovered, undefined);
  assert.deepEqual(stale, []);
});

test('an entry or a text that matches nothing any more is reported', () => {
  const failed = [{ id: 'GET /v1/a 200', problems: ['schema: /x must be string'] }];
  const issues = [
    { check: 'GET /v1/a 200', problem: 'reported', expect: ['/x must be string', '/gone must be string'] },
    { check: 'GET /v1/fixed 200', problem: 'reported', expect: ['anything'] },
  ];
  const { known, unexpected, stale } = sortFailures(failed, issues);
  assert.equal(known.length, 1);
  assert.equal(unexpected.length, 0);
  assert.equal(stale.length, 2);
  assert.match(stale[0], /GET \/v1\/a 200.*\/gone must be string/);
  assert.match(stale[1], /GET \/v1\/fixed 200.*passes now/);
});

test('an entry without expected texts hides nothing', () => {
  const failed = [{ id: 'GET /v1/a 200', problems: ['schema: /x must be string'] }];
  for (const expect of [undefined, [], [''], 'text']) {
    const { known, unexpected, stale } = sortFailures(failed, [{ check: 'GET /v1/a 200', problem: 'reported', expect }]);
    assert.equal(known.length, 0);
    assert.deepEqual(unexpected.map((result) => result.id), ['GET /v1/a 200']);
    assert.equal(stale.length, 1);
  }
  assert.deepEqual(sortFailures([], []), { known: [], unexpected: [], stale: [] });
});
