import { readdirSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import {
  Body,
  Controller,
  Get,
  Header,
  Module,
  Post,
  Query,
  StreamableFile,
  UnprocessableEntityException,
} from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnySignedIn, Public } from '../src/common/auth/decorators.js';
import {
  COMPRESSION_THRESHOLD_BYTES,
  NoCompression,
  SYNC_COMPRESSION_MAX_BYTES,
} from '../src/common/http/compression.js';
import { ConditionalGet, etagOf } from '../src/common/http/conditional-get.js';
import { EmptyBodyAccepted } from '../src/common/http/empty-body.js';
import { EMPTY_BODY_ACCEPTED, NO_COMPRESSION } from '../src/common/http/route-marker.js';
import { PER_USER_LIMIT_KEY } from '../src/common/rate-limit/per-user-limit.js';
import { ModelAccessController } from '../src/modules/bim/model-access.controller.js';
import { ConfigError, loadConfig } from '../src/config/env.js';
import { createTestApp, type TestApp, TEST_ENV } from './helpers/auth.js';

/**
 * P2-COMPRESS: response compression (`src/common/http/compression.ts`, docs/10 "Compression"). No database: the
 * routes below exist only here. The site layout answers on PostgreSQL are in `site-layout-db.test.ts`, the sizes
 * and the added time in `site-layout-perf.test.ts`, the CSV export in `explorer-export-abort-db.test.ts`.
 */
const WEB = 'https://nexus.example';
/** A made-up secret, built here so that the file holds nothing that looks like a key. */
const SECRET = Buffer.from(['secret', 'token', 'never', 'compressed'].join('-')).toString(
  'base64url',
);

/** Repetitive JSON, as a list answer is: `rows` items of about 100 bytes each. */
function rows(count: number): { items: object[] } {
  return {
    items: Array.from({ length: count }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      name: `Level ${i}`,
      elevationM: i * 3.6,
      elevationSource: 'model',
    })),
  };
}

const LOOKS_COMPRESSED = `x ${'marks the spot. '.repeat(400)}`;

@Controller('test-compress')
class TestCompressController {
  /** About 50 kB. */
  @AnySignedIn()
  @Get('list')
  list(): object {
    return rows(500);
  }

  /** About 500 kB: over the size the plugin compresses in one go on any machine, so it is compressed as a stream. */
  @AnySignedIn()
  @Get('large')
  large(): object {
    return rows(5000);
  }

  @AnySignedIn()
  @Get('small')
  small(): object {
    return rows(3);
  }

  @AnySignedIn()
  @Get('kept')
  @ConditionalGet()
  kept(): object {
    return rows(500);
  }

  /** A secret beside text the caller chose: what BREACH needs. Large enough that it would be compressed. */
  @Public()
  @Post('secret')
  @NoCompression()
  secret(@Query('echo') echo: string | undefined): object {
    if (echo === 'refuse') throw new UnprocessableEntityException('Not this one.');
    return { accessToken: SECRET, echo, ...rows(100) };
  }

  @AnySignedIn()
  @Post('echo')
  echo(@Body() body: unknown): { body: unknown } {
    return { body };
  }

  @AnySignedIn()
  @Get('csv')
  csv(): StreamableFile {
    const lines = Array.from({ length: 2000 }, (_, i) => `"DG ${i}","kw",${i},1.25,2.5\r\n`);
    return new StreamableFile(Readable.from(lines, { objectMode: false }), {
      type: 'text/csv; charset=utf-8',
      disposition: 'attachment; filename="test.csv"',
    });
  }

  /** Text whose first two bytes, "x ", are also how a zlib stream starts. */
  @AnySignedIn()
  @Get('text')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  text(): string {
    return LOOKS_COMPRESSED;
  }

  /** A server-sent event stream, if one is ever added: its type is never compressed. */
  @AnySignedIn()
  @Get('events')
  @Header('Content-Type', 'text/event-stream')
  events(): string {
    return 'data: {"a":1}\n\n'.repeat(500);
  }

  /** An answer the handler compressed itself. */
  @AnySignedIn()
  @Get('already')
  @Header('Content-Type', 'application/json')
  @Header('Content-Encoding', 'gzip')
  already(): StreamableFile {
    return new StreamableFile(gzipSync(JSON.stringify(rows(500))));
  }
}

@Module({ controllers: [TestCompressController] })
class TestCompressModule {}

const decoders: Record<string, (bytes: Buffer) => Buffer> = {
  br: brotliDecompressSync,
  gzip: gunzipSync,
};

describe('response compression (P2-COMPRESS)', () => {
  let t: TestApp;
  let token: string;
  let port: number;

  beforeAll(async () => {
    t = await createTestApp({
      extraModules: [TestCompressModule],
      env: { CORS_ALLOWED_ORIGINS: WEB },
    });
    token = await t.token();
    await t.app.listen(0, '127.0.0.1');
    port = (t.app.getHttpServer().address() as AddressInfo).port;
  });
  afterAll(async () => {
    await t.app.close();
  });

  const get = (url: string, headers: Record<string, string> = {}, method: 'GET' | 'HEAD' = 'GET') =>
    t.app.inject({ method, url, headers: { authorization: `Bearer ${token}`, ...headers } });
  const vary = (res: { headers: Record<string, unknown> }): string[] =>
    String(res.headers['vary'] ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name !== '');

  describe.each(['/v1/test-compress/list', '/v1/test-compress/large'])('%s', (url) => {
    it('is sent as it is to a request that names no encoding', async () => {
      const res = await get(url);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.rawPayload.length).toBeGreaterThan(COMPRESSION_THRESHOLD_BYTES);
      expect(vary(res)).toContain('accept-encoding');
    });

    it.each(['br', 'gzip'])(
      'is compressed with %s when the request asks, to the same bytes',
      async (encoding) => {
        const plain = await get(url);
        const res = await get(url, { 'accept-encoding': encoding });
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-encoding']).toBe(encoding);
        expect(res.headers['content-type']).toBe(plain.headers['content-type']);
        expect(vary(res)).toContain('accept-encoding');
        expect(decoders[encoding]!(res.rawPayload).equals(plain.rawPayload)).toBe(true);
        // Repetitive JSON: well under a fifth of the size.
        expect(res.rawPayload.length).toBeLessThan(plain.rawPayload.length / 5);
        // Up to 64 kB: compressed in one call, with the length of the bytes on the wire. Over it: a stream, no length.
        if (plain.rawPayload.length <= SYNC_COMPRESSION_MAX_BYTES) {
          expect(res.headers['content-length']).toBe(String(res.rawPayload.length));
        } else {
          expect(res.headers['content-length']).toBeUndefined();
        }
      },
    );
  });

  it.each([
    ['gzip, deflate, br, zstd', 'br'], // what a browser sends
    ['gzip, deflate', 'gzip'],
    ['br;q=0.5, gzip;q=1', 'gzip'],
    ['br;q=0, gzip', 'gzip'],
    ['identity', undefined],
    ['deflate', undefined],
    ['zstd', undefined],
    ['br;q=0, gzip;q=0', undefined],
    ['', undefined],
  ])('Accept-Encoding "%s" answers %s', async (accept, encoding) => {
    const res = await get('/v1/test-compress/list', { 'accept-encoding': accept });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBe(encoding);
    const body = encoding ? decoders[encoding]!(res.rawPayload) : res.rawPayload;
    expect(JSON.parse(body.toString('utf8'))).toEqual(rows(500));
  });

  it('leaves an answer under 1 kB as it is, and still says the answer varies', async () => {
    const res = await get('/v1/test-compress/small', { 'accept-encoding': 'br, gzip' });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.length).toBeLessThan(COMPRESSION_THRESHOLD_BYTES);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.json()).toEqual(rows(3));
    expect(vary(res)).toContain('accept-encoding');
  });

  it('leaves a small error as it is (401, 404)', async () => {
    const noToken = await t.app.inject({
      method: 'GET',
      url: '/v1/test-compress/list',
      headers: { 'accept-encoding': 'br' },
    });
    expect(noToken.statusCode).toBe(401);
    expect(noToken.headers['content-encoding']).toBeUndefined();
    expect(noToken.headers['content-type']).toContain('application/problem+json');
    expect(noToken.json<{ status: number }>().status).toBe(401);
    const unknown = await get('/v1/no-such-route', { 'accept-encoding': 'br' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.headers['content-encoding']).toBeUndefined();
    expect(unknown.json<{ status: number }>().status).toBe(404);
  });

  describe('a kept answer (@ConditionalGet)', () => {
    const url = '/v1/test-compress/kept';

    it('has the same strong ETag for br, gzip and none: the tag of the bytes before compression', async () => {
      const plain = await get(url);
      const etag = plain.headers['etag'] as string;
      expect(etag).toMatch(/^"[A-Za-z0-9_-]{43}"$/);
      expect(etag).toBe(etagOf(plain.rawPayload));
      for (const encoding of ['br', 'gzip']) {
        const res = await get(url, { 'accept-encoding': encoding });
        expect(res.headers['content-encoding'], encoding).toBe(encoding);
        expect(res.headers['etag'], encoding).toBe(etag);
        expect(res.headers['cache-control'], encoding).toBe('private, no-cache');
        expect(etagOf(decoders[encoding]!(res.rawPayload)), encoding).toBe(etag);
        // Not the tag of the compressed bytes.
        expect(etagOf(res.rawPayload), encoding).not.toBe(etag);
      }
    });

    it.each(['br', 'gzip', 'gzip, deflate, br, zstd'])(
      'answers 304 with no body and no encoding to a request that accepts %s',
      async (accept) => {
        const etag = (await get(url, { 'accept-encoding': accept })).headers['etag'] as string;
        // The tag as sent, a weak form of it (a proxy that compresses makes a tag weak), and a list.
        for (const sent of [etag, `W/${etag}`, `"other", W/${etag}`]) {
          const res = await get(url, { 'accept-encoding': accept, 'if-none-match': sent });
          expect(res.statusCode, sent).toBe(304);
          expect(res.rawPayload.length, sent).toBe(0);
          expect(res.headers['content-encoding'], sent).toBeUndefined();
          expect(res.headers['content-type'], sent).toBeUndefined();
          expect(res.headers['etag'], sent).toBe(etag);
          expect(res.headers['cache-control'], sent).toBe('private, no-cache');
          expect(vary(res), sent).toContain('accept-encoding');
        }
        const other = await get(url, { 'accept-encoding': accept, 'if-none-match': '"other"' });
        expect(other.statusCode).toBe(200);
        expect(other.headers['content-encoding']).toBeDefined();
        expect(other.headers['etag']).toBe(etag);
      },
    );

    it('answers HEAD with the headers of the GET and no body', async () => {
      const etag = (await get(url)).headers['etag'] as string;
      const head = await get(url, { 'accept-encoding': 'br' }, 'HEAD');
      expect(head.statusCode).toBe(200);
      expect(head.rawPayload.length).toBe(0);
      expect(head.headers['etag']).toBe(etag);
      // A HEAD is never compressed: the headers of the uncompressed GET.
      expect(head.headers['content-encoding']).toBeUndefined();
      expect(head.headers['content-length']).toBe(String((await get(url)).rawPayload.length));
      expect(vary(head)).toContain('accept-encoding');
      const same = await get(url, { 'accept-encoding': 'br', 'if-none-match': etag }, 'HEAD');
      expect(same.statusCode).toBe(304);
      expect(same.rawPayload.length).toBe(0);
      expect(same.headers['etag']).toBe(etag);
    });
  });

  describe('a route that answers a secret (@NoCompression)', () => {
    const post = (query: string, headers: Record<string, string>) =>
      t.app.inject({ method: 'POST', url: `/v1/test-compress/secret${query}`, headers });

    it.each(['br', 'gzip', 'gzip, deflate, br, zstd'])(
      'is never compressed, whatever the request accepts (%s)',
      async (accept) => {
        const res = await post(`?echo=${SECRET.slice(0, 20)}`, { 'accept-encoding': accept });
        expect(res.statusCode).toBe(201);
        expect(res.rawPayload.length).toBeGreaterThan(COMPRESSION_THRESHOLD_BYTES);
        expect(res.headers['content-encoding']).toBeUndefined();
        expect(res.headers['cache-control']).toBe('no-store');
        expect(vary(res)).not.toContain('accept-encoding');
        expect(res.json<{ accessToken: string }>().accessToken).toBe(SECRET);
      },
    );

    it('has the same length whatever the caller guesses: the size says nothing about the secret', async () => {
      const right = await post(`?echo=${SECRET.slice(0, 20)}`, { 'accept-encoding': 'br' });
      const wrong = await post(`?echo=${'z'.repeat(20)}`, { 'accept-encoding': 'br' });
      expect(right.rawPayload.length).toBe(wrong.rawPayload.length);
    });

    it('does not compress its errors either', async () => {
      const res = await post('?echo=refuse', { 'accept-encoding': 'br' });
      expect(res.statusCode).toBe(422);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('GET /v1/config (the map key) is not compressed and not kept', async () => {
      const res = await get('/v1/config', { 'accept-encoding': 'br, gzip' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.headers['cache-control']).toBe('no-store');
      expect(vary(res)).not.toContain('accept-encoding');
      expect(res.json<{ arcgis: object }>().arcgis).toBeDefined();
    });

    it('cannot also be a kept answer, in either order: defining the handler throws', () => {
      const refused = /@NoCompression .* cannot be a @ConditionalGet/;
      expect(() => {
        class SecretThenKept {
          @ConditionalGet()
          @NoCompression()
          both(): void {}
        }
        return SecretThenKept;
      }).toThrow(refused);
      expect(() => {
        class KeptThenSecret {
          @NoCompression()
          @ConditionalGet()
          both(): void {}
        }
        return KeptThenSecret;
      }).toThrow(refused);
    });
  });

  describe('streams and types', () => {
    it.each(['br', 'gzip'])('a streamed CSV is the same file through %s', async (encoding) => {
      const plain = await get('/v1/test-compress/csv');
      expect(plain.headers['content-encoding']).toBeUndefined();
      const res = await get('/v1/test-compress/csv', { 'accept-encoding': encoding });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding']).toBe(encoding);
      expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
      expect(res.headers['content-disposition']).toBe('attachment; filename="test.csv"');
      expect(decoders[encoding]!(res.rawPayload).equals(plain.rawPayload)).toBe(true);
      expect(res.rawPayload.length).toBeLessThan(plain.rawPayload.length / 3);
    });

    it.each(['br', 'gzip'])(
      'text that starts like a zlib stream ("x ") is really compressed with %s, not passed on as it is',
      async (encoding) => {
        const res = await get('/v1/test-compress/text', { 'accept-encoding': encoding });
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-encoding']).toBe(encoding);
        expect(res.rawPayload.length).toBeLessThan(LOOKS_COMPRESSED.length / 5);
        expect(decoders[encoding]!(res.rawPayload).toString('utf8')).toBe(LOOKS_COMPRESSED);
      },
    );

    it('leaves the answer alone for a request with the header x-no-compression', async () => {
      const res = await get('/v1/test-compress/list', {
        'accept-encoding': 'br, gzip',
        'x-no-compression': '1',
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.json()).toEqual(rows(500));
      expect(vary(res)).toContain('accept-encoding');
    });

    it('never compresses an event stream', async () => {
      const res = await get('/v1/test-compress/events', { 'accept-encoding': 'br, gzip' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/event-stream');
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.body).toBe('data: {"a":1}\n\n'.repeat(500));
    });

    it('does not compress twice an answer that already has a Content-Encoding', async () => {
      const res = await get('/v1/test-compress/already', { 'accept-encoding': 'br, gzip' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding']).toBe('gzip');
      expect(JSON.parse(gunzipSync(res.rawPayload).toString('utf8'))).toEqual(rows(500));
    });
  });

  describe('beside CORS and the request body', () => {
    it('keeps Vary: Origin and the exposed headers of an allowed origin', async () => {
      const res = await get('/v1/test-compress/list', { origin: WEB, 'accept-encoding': 'br' });
      expect(res.headers['content-encoding']).toBe('br');
      expect(res.headers['access-control-allow-origin']).toBe(WEB);
      expect(res.headers['access-control-expose-headers']).toBe(
        'Retry-After, X-Correlation-Id, X-Data-Lag-Seconds',
      );
      expect(vary(res).sort()).toEqual(['accept-encoding', 'origin']);
    });

    it('does not inflate a compressed request body: it is refused, not read', async () => {
      const res = await t.app.inject({
        method: 'POST',
        url: '/v1/test-compress/echo',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'content-encoding': 'gzip',
        },
        payload: gzipSync(JSON.stringify({ name: 'a', count: 1 })),
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('over a real socket', () => {
    const fetchRaw = (
      path: string,
      headers: Record<string, string>,
      method = 'GET',
    ): Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }> =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port,
            method,
            path,
            headers: { authorization: `Bearer ${token}`, ...headers },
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
            res.on('error', reject);
          },
        );
        req.on('error', reject);
        req.end();
      });

    it.each(['br', 'gzip'])('the large answer arrives whole through %s', async (encoding) => {
      const plain = await fetchRaw('/v1/test-compress/large', {});
      expect(plain.headers['content-encoding']).toBeUndefined();
      const res = await fetchRaw('/v1/test-compress/large', { 'accept-encoding': encoding });
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBe(encoding);
      // Over 64 kB: a stream, sent in chunks with no length.
      expect(res.headers['content-length']).toBeUndefined();
      expect(res.headers['transfer-encoding']).toBe('chunked');
      expect(decoders[encoding]!(res.body).equals(plain.body)).toBe(true);
      // Up to 64 kB: one call, with the length of the compressed bytes.
      const list = await fetchRaw('/v1/test-compress/list', { 'accept-encoding': encoding });
      expect(list.headers['content-encoding']).toBe(encoding);
      expect(list.headers['content-length']).toBe(String(list.body.length));
      expect(list.headers['transfer-encoding']).toBeUndefined();
    });

    it('a 304 and a HEAD carry no body', async () => {
      const first = await fetchRaw('/v1/test-compress/kept', { 'accept-encoding': 'br' });
      const etag = String(first.headers['etag']);
      const again = await fetchRaw('/v1/test-compress/kept', {
        'accept-encoding': 'br',
        'if-none-match': etag,
      });
      expect(again.status).toBe(304);
      expect(again.body.length).toBe(0);
      expect(again.headers['content-encoding']).toBeUndefined();
      const head = await fetchRaw('/v1/test-compress/kept', { 'accept-encoding': 'br' }, 'HEAD');
      expect(head.status).toBe(200);
      expect(head.body.length).toBe(0);
      expect(head.headers['etag']).toBe(etag);
      expect(head.headers['content-encoding']).toBeUndefined();
    });
  });
});

describe('route markers (P2-COMPRESS)', () => {
  it('model access (P2-38) keeps all three of its markers: no compression, an empty body, its own limit', () => {
    const handler = ModelAccessController.prototype.access;
    // The two that are route config, merged into one object and not the last one only.
    const config = Reflect.getMetadata('__fastify_route_config__', handler) as Record<
      string,
      unknown
    >;
    expect(config).toEqual({ [NO_COMPRESSION]: true, [EMPTY_BODY_ACCEPTED]: true });
    // The limit is Nest metadata of its own, read by PerUserLimitGuard.
    expect(Reflect.getMetadata(PER_USER_LIMIT_KEY, handler)).toMatchObject({
      name: 'model-access',
      code: 'model_access_rate_limited',
    });
    // And the answer is not kept.
    expect(Reflect.getMetadata('__headers__', handler)).toEqual([
      { name: 'Cache-Control', value: 'no-store' },
    ]);
  });

  it('an empty-body route may also be a kept answer or a secret one; the markers add up in any order', () => {
    class Both {
      @EmptyBodyAccepted()
      @NoCompression()
      first(): void {}

      @NoCompression()
      @EmptyBodyAccepted()
      second(): void {}
    }
    for (const handler of [Both.prototype.first, Both.prototype.second]) {
      expect(Reflect.getMetadata('__fastify_route_config__', handler)).toEqual({
        [NO_COMPRESSION]: true,
        [EMPTY_BODY_ACCEPTED]: true,
      });
    }
  });

  it("no file of the API uses Nest's @RouteConfig but route-marker.ts: it would drop the other markers", () => {
    const src = new URL('../src/', import.meta.url);
    const using = (readdirSync(src, { recursive: true }) as string[])
      .map((file) => file.replaceAll('\\', '/'))
      .filter((file) => file.endsWith('.ts') && file !== 'common/http/route-marker.ts')
      .filter((file) => /\bRouteConfig\b/.test(readFileSync(new URL(file, src), 'utf8')));
    expect(using).toEqual([]);
  });
});

describe('RESPONSE_COMPRESSION (P2-COMPRESS)', () => {
  it('is on unless set to off, and takes nothing else', () => {
    expect(loadConfig({ ...TEST_ENV }).http.compression).toBe(true);
    expect(loadConfig({ ...TEST_ENV, RESPONSE_COMPRESSION: '' }).http.compression).toBe(true);
    expect(loadConfig({ ...TEST_ENV, RESPONSE_COMPRESSION: 'on' }).http.compression).toBe(true);
    expect(loadConfig({ ...TEST_ENV, RESPONSE_COMPRESSION: 'off' }).http.compression).toBe(false);
    expect(() => loadConfig({ ...TEST_ENV, RESPONSE_COMPRESSION: 'false' })).toThrow(ConfigError);
  });

  it('off: nothing is compressed and the kept answer keeps its tag (a proxy in front compresses)', async () => {
    const on = await createTestApp({ extraModules: [TestCompressModule] });
    const off = await createTestApp({
      extraModules: [TestCompressModule],
      env: { RESPONSE_COMPRESSION: 'off' },
    });
    try {
      const headers = {
        authorization: `Bearer ${await off.token()}`,
        'accept-encoding': 'br, gzip',
      };
      const res = await off.app.inject({ method: 'GET', url: '/v1/test-compress/kept', headers });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(String(res.headers['vary']).toLowerCase()).not.toContain('accept-encoding');
      expect(res.json()).toEqual(rows(500));
      const compressed = await on.app.inject({
        method: 'GET',
        url: '/v1/test-compress/kept',
        headers: { ...headers, authorization: `Bearer ${await on.token()}` },
      });
      expect(compressed.headers['content-encoding']).toBe('br');
      expect(res.headers['etag']).toBe(compressed.headers['etag']);
    } finally {
      await on.app.close();
      await off.app.close();
    }
  });
});
