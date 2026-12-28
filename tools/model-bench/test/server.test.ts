import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApsClient } from '../src/lib/aps.js';
import { startBenchServer, type BenchServer } from '../src/lib/server.js';
import { FAKE_TOKEN, fakeAps } from './fake-aps.js';

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/** A raw request, so the test controls the Host header and the path exactly as sent. */
function get(
  server: BenchServer,
  rawPath: string,
  headers: Record<string, string> = {},
  method = 'GET',
): Promise<Answer> {
  const port = Number(new URL(server.url).port);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: rawPath,
        method,
        headers: { host: `localhost:${port}`, ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

let root: string;
let server: BenchServer;
let withAps: BenchServer;
const fake = fakeAps();
const script = `console.log("${'bench '.repeat(400)}");`;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'model-bench-server-'));
  const web = path.join(root, 'web');
  const models = path.join(root, 'models');
  await mkdir(path.join(web, 'assets'), { recursive: true });
  await mkdir(path.join(models, 'demo'), { recursive: true });
  await mkdir(path.join(models, 'urn-only'), { recursive: true });
  await writeFile(path.join(web, 'index.html'), '<!doctype html><title>bench</title>');
  await writeFile(path.join(web, 'assets', 'app-abc123.js'), script);
  await writeFile(path.join(root, 'secret.txt'), 'outside the web folder');
  await writeFile(path.join(models, 'demo', 'model.frag'), Buffer.from([1, 2, 3, 4]));
  await writeFile(path.join(models, 'demo', 'storeys.json'), '{"storeys":[]}');
  await writeFile(path.join(models, 'demo', 'convert.json'), '{"note":"not served"}');
  await writeFile(
    path.join(models, 'demo', 'aps.json'),
    '{"urn":"dXJuOmFiYw","region":"EMEA","format":"svf2"}',
  );
  await writeFile(path.join(models, 'urn-only', 'aps.json'), '{"urn":"not a urn !!"}');
  server = await startBenchServer({ port: 0, webDir: web, modelsDir: models });
  withAps = await startBenchServer({
    port: 0,
    webDir: web,
    modelsDir: models,
    aps: new ApsClient({ clientId: 'id', clientSecret: 'secret-value' }, { fetch: fake.fetch }),
  });
});
afterAll(async () => {
  await server.close();
  await withAps.close();
  await rm(root, { recursive: true, force: true });
});

describe("the bench's own server", () => {
  it('listens on the loopback address only', () => {
    expect(server.server.address()).toMatchObject({ address: '127.0.0.1' });
  });

  it('refuses a request for another host name (a page of another site, by DNS)', async () => {
    expect((await get(server, '/', { host: 'evil.example' })).status).toBe(403);
    expect((await get(server, '/api/aps/token', { host: 'evil.example:8790' })).status).toBe(403);
    expect((await get(server, '/', { host: '127.0.0.1:1' })).status).toBe(200);
  });

  it('answers GET and HEAD only', async () => {
    expect((await get(server, '/', {}, 'POST')).status).toBe(405);
    expect((await get(server, '/api/aps/token', {}, 'DELETE')).status).toBe(405);
  });

  it('serves the page uncached and hashed assets cached for good, compressed', async () => {
    const page = await get(server, '/');
    expect(page.status).toBe(200);
    expect(page.headers['cache-control']).toBe('no-cache');

    const asset = await get(server, '/assets/app-abc123.js', { 'accept-encoding': 'gzip, br' });
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(asset.headers['content-encoding']).toBe('br');
    expect(asset.body.length).toBeLessThan(script.length / 4);
    expect(brotliDecompressSync(asset.body).toString()).toBe(script);

    const plain = await get(server, '/assets/app-abc123.js');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body.toString()).toBe(script);

    const again = await get(server, '/assets/app-abc123.js', {
      'if-none-match': String(asset.headers['etag']),
    });
    expect(again.status).toBe(304);
  });

  it('never leaves the web folder', async () => {
    for (const attempt of [
      '/../secret.txt',
      '/..%2Fsecret.txt',
      '/assets/../../secret.txt',
      '/%2e%2e/secret.txt',
      '/..\\secret.txt',
    ]) {
      const answer = await get(server, attempt);
      expect(answer.status, attempt).toBe(404);
      expect(answer.body.toString()).not.toContain('outside');
    }
    expect((await get(server, '/%E0%A4%A')).status).toBe(400);
  });

  it('serves only the two model files, as they are, and caches a versioned address for good', async () => {
    const frag = await get(server, '/models/demo/model.frag?v=1', { 'accept-encoding': 'br' });
    expect([...frag.body]).toEqual([1, 2, 3, 4]);
    expect(frag.headers['content-encoding']).toBeUndefined();
    expect(frag.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect((await get(server, '/models/demo/model.frag')).headers['cache-control']).toBe(
      'no-cache',
    );
    expect((await get(server, '/models/demo/storeys.json')).status).toBe(200);
    for (const attempt of [
      '/models/demo/convert.json',
      '/models/demo/aps.json',
      '/models/../web/index.html',
      '/models/Demo/model.frag',
      '/models/demo/..%2Fdemo%2Fmodel.frag',
    ]) {
      expect((await get(server, attempt)).status, attempt).toBe(404);
    }
  });

  it('lists the models and gives a URN only when it looks like one', async () => {
    const list = JSON.parse((await get(server, '/api/models')).body.toString()) as {
      id: string;
      hasFragments: boolean;
      hasUrn: boolean;
    }[];
    expect(list.map((m) => [m.id, m.hasFragments, m.hasUrn])).toEqual([
      ['demo', true, true],
      ['urn-only', false, true],
    ]);
    expect(JSON.parse((await get(server, '/api/models/demo/aps')).body.toString())).toEqual({
      urn: 'dXJuOmFiYw',
      region: 'EMEA',
      format: 'svf2',
    });
    expect((await get(server, '/api/models/urn-only/aps')).status).toBe(404);
    expect((await get(server, '/api/models/..%2F..%2Fx/aps')).status).toBe(404);
  });

  it('has no token to give without APS credentials', async () => {
    const answer = await get(server, '/api/aps/token');
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.body.toString())).toEqual({ error: 'aps_not_configured' });
  });

  it('gives its own page a viewables:read token, uncached, and refuses another site', async () => {
    const answer = await get(withAps, '/api/aps/token', { 'sec-fetch-site': 'same-origin' });
    expect(answer.status).toBe(200);
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(answer.body.toString())).toMatchObject({ access_token: FAKE_TOKEN });
    const sent = fake.requests.filter((r) => r.url.endsWith('/token'));
    expect(new URLSearchParams(sent[0]?.body ?? '').get('scope')).toBe('viewables:read');

    expect((await get(withAps, '/api/aps/token', { 'sec-fetch-site': 'cross-site' })).status).toBe(
      403,
    );
    expect((await get(withAps, '/api/aps/token', { 'sec-fetch-site': 'same-site' })).status).toBe(
      403,
    );
  });

  it('says only the status when Autodesk refuses the token', async () => {
    const failing = fakeAps();
    failing.failNext = { match: /token/, status: 401, body: 'secret-value was wrong' };
    const one = await startBenchServer({
      port: 0,
      webDir: path.join(root, 'web'),
      modelsDir: path.join(root, 'models'),
      aps: new ApsClient(
        { clientId: 'id', clientSecret: 'secret-value' },
        { fetch: failing.fetch },
      ),
    });
    try {
      const answer = await get(one, '/api/aps/token');
      expect(answer.status).toBe(502);
      expect(answer.body.toString()).toBe('{"error":"aps_token_failed","status":401}');
    } finally {
      await one.close();
    }
  });

  it('refuses to start without a built page', async () => {
    await expect(startBenchServer({ port: 0, webDir: path.join(root, 'nothing') })).rejects.toThrow(
      /not built/,
    );
  });
});
