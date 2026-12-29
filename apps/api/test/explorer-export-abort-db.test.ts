import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { Logger } from '@nestjs/common';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ExportLimiter } from '../src/modules/explorer/export-limiter.js';
import { ExportSendLimit } from '../src/modules/explorer/export-send-limit.js';
import { ExplorerService } from '../src/modules/explorer/explorer.service.js';
import { createHistoryFixture, P1, DAY, type HistoryFixture } from './helpers/history-fixture.js';

/**
 * A client that drops the connection while the CSV is still being sent must not keep its export slot (A-M2b):
 * the limiter is released when the response stream closes, also when it closes early. Uses a real HTTP server on
 * a free port (not `inject`), so the abort is a real socket close.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)('CSV export: client abort (S7-01)', () => {
  let fx: HistoryFixture;
  let port: number;
  let asset: string;
  let limiter: ExportLimiter;
  let me: string;
  let token: string;

  beforeAll(async () => {
    fx = await createHistoryFixture();
    asset = await fx.addAsset({ project: P1, name: 'DG big export' });
    // 15 days of 5-minute buckets with 8 keys: 8 series x 2 (compare) x 2,016 buckets = about 32,000 CSV rows
    // (several MB), far more than the socket buffers hold, so the stream is still open when the client leaves.
    // The values are random numbers of 15 to 17 digits, a different set in every bucket (the `b` in the inner
    // query makes it run once a row): digits do not compress well, so the file is still far larger than the
    // buffers after Brotli or gzip, and the abort tests mean the same thing with compression (P2-COMPRESS).
    await fx.admin.query(
      `INSERT INTO telemetry.rollup_5m (asset_id, bucket, stats, packets)
       SELECT $1, b,
              (SELECT jsonb_object_agg('p' || i, jsonb_build_object(
                        'min', random() * 1000, 'max', 1000 + random() * 1000, 'avg', 500 + random() * 1000,
                        'last', random() * 1000, 'n', 5 + 0 * extract(epoch FROM b)::int))
                 FROM generate_series(0, 7) i),
              5
         FROM generate_series(date_bin('5 minutes', now(), timestamptz '2000-01-01') - interval '15 days',
                              date_bin('5 minutes', now(), timestamptz '2000-01-01'), interval '5 minutes') b`,
      [asset],
    );
    await fx.app.listen(0, '127.0.0.1');
    port = (fx.app.getHttpServer().address() as AddressInfo).port;
    limiter = fx.app.get(ExportLimiter, { strict: false });
    me = (await fx.get('/v1/me', 'project_manager')).json<{ id: string }>().id;
    const res = await fx.app.inject({
      method: 'POST',
      url: '/v1/dev/token',
      payload: { user: 'project_manager' },
    });
    token = res.json<{ accessToken: string }>().accessToken;
  }, 180_000);
  afterAll(async () => {
    await fx?.close();
  });

  /** True while the user's export slot is taken. */
  const slotTaken = (): boolean => {
    try {
      limiter.acquire(me)();
      return false;
    } catch {
      return true;
    }
  };

  // Without compression and with each encoding (P2-COMPRESS): the compressor is in the pipeline between the rows
  // and the socket. The slot follows the response, not the rows: Brotli reads the whole file before it sends
  // much, so a slot freed when the rows were read would be free while the export was still being sent.
  const ACCEPTS = [undefined, 'br', 'gzip'] as const;
  const accepting = (accept: string | undefined): Record<string, string> =>
    accept === undefined ? {} : { 'accept-encoding': accept };

  it.each(ACCEPTS)(
    'frees the export slot when the client aborts mid-stream (Accept-Encoding: %s)',
    async (accept) => {
      const body = JSON.stringify({
        series: Array.from({ length: 8 }, (_, i) => ({ assetId: asset, parameter: `p${i}` })),
        from: new Date(Date.now() - 7 * DAY + 60_000).toISOString(),
        to: new Date().toISOString(),
        resolution: '5m',
        compare: 'previous_period',
      });
      let req: ClientRequest | undefined;
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        req = request(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/v1/explorer/export',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              ...accepting(accept),
            },
          },
          (r) => {
            // Read nothing: the server's writes back up and the stream stays open.
            r.pause();
            resolve(r);
          },
        );
        req.on('error', reject);
        req.end(body);
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.headers['content-encoding']).toBe(accept);
      // The export is still being sent: the user's slot is held.
      expect(slotTaken()).toBe(true);

      // The client goes away mid-stream.
      res.destroy();
      req?.destroy();

      const deadline = Date.now() + 10_000;
      while (slotTaken() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(slotTaken()).toBe(false);

      // The user can export again straight away (no 429).
      const again = await fx.post(
        '/v1/explorer/export',
        {
          series: [{ assetId: asset, parameter: 'p0' }],
          from: new Date(Date.now() - DAY).toISOString(),
          to: new Date().toISOString(),
          resolution: '1h',
        },
        'project_manager',
      );
      expect(again.statusCode).toBe(200);
    },
  );

  // P2-EXPORT-SENDLIMIT: a client that does not take the file holds its slot only up to the limit of the whole
  // request (EXPORT_MAX_SEND_SECONDS, here a fraction of a second). The timer starts with the request, so with
  // this limit the cut may come during the read: the read then stops at its next statement (503 on a closed
  // connection), and the slot is freed all the same. The timer itself is in export-send-limit.test.ts.
  describe('the send limit', () => {
    const bigBody = (): string =>
      JSON.stringify({
        series: Array.from({ length: 8 }, (_, i) => ({ assetId: asset, parameter: `p${i}` })),
        from: new Date(Date.now() - 7 * DAY + 60_000).toISOString(),
        to: new Date().toISOString(),
        resolution: '5m',
        compare: 'previous_period',
      });
    const send = (body: string, accept: string | undefined): Promise<IncomingMessage> =>
      new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/v1/explorer/export',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              ...accepting(accept),
            },
          },
          resolve,
        );
        req.on('error', reject);
        req.end(body);
      });
    const cutLines = (warn: { mock: { calls: unknown[][] } }): string[] =>
      warn.mock.calls.map((call) => String(call[0])).filter((line) => /csv_export_cut/.test(line));

    it.each(ACCEPTS)(
      'cuts a client that stops reading, frees its slot and logs one line (Accept-Encoding: %s)',
      async (accept) => {
        const sendLimit = fx.app.get(ExportSendLimit, { strict: false });
        const before = sendLimit.maxSendMs;
        const warn = vi.spyOn(Logger.prototype, 'warn');
        sendLimit.maxSendMs = 400;
        try {
          const started = Date.now();
          // Read nothing, and do not leave: without the limit this would hold the slot for good. With Brotli the
          // first byte may not have been sent at the limit; the cut then ends the request before its response.
          const res = await send(bigBody(), accept).catch(() => null);
          // Listened for from the start: a response with little in it (a compressed one) may be closed by the cut
          // while this test is still waiting for the slot.
          let closed: Promise<void> | undefined;
          if (res) {
            expect(res.statusCode).toBe(200);
            res.pause();
            res.on('error', () => undefined); // the cut is an aborted response on this side
            const response = res;
            closed = response.closed
              ? Promise.resolve()
              : new Promise<void>((resolve) => response.once('close', () => resolve()));
          }
          // A client that reads nothing does not see the cut. The server does: the slot is freed at the limit,
          // and not before.
          const deadline = Date.now() + 10_000;
          while (slotTaken() && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
          }
          expect(slotTaken()).toBe(false);
          expect(Date.now() - started).toBeGreaterThanOrEqual(350);
          // When the client reads on, the file ends early and is not whole.
          if (res) {
            res.resume();
            await closed;
            expect(res.complete).toBe(false);
          }

          // One line: the user's id, the limit and the bytes sent. Nothing of the query.
          const lines = cutLines(warn);
          expect(lines).toHaveLength(1);
          expect(lines[0]).toContain(`user=${me}`);
          expect(lines[0]).toContain(' reason=limit after_ms=400 ');
          expect(lines[0]).toMatch(/ sent_bytes=\d+:/);
          expect(lines[0]).not.toContain(asset);
          expect(lines[0]).not.toMatch(/p[0-7]|5m|previous_period/);
        } finally {
          sendLimit.maxSendMs = before;
          warn.mockRestore();
        }
        // The user can export again straight away.
        const again = await fx.post(
          '/v1/explorer/export',
          {
            series: [{ assetId: asset, parameter: 'p0' }],
            from: new Date(Date.now() - DAY).toISOString(),
            to: new Date().toISOString(),
            resolution: '1h',
          },
          'project_manager',
        );
        expect(again.statusCode).toBe(200);
      },
      30_000,
    );

    it('does not cut a download that is read, and its timer is gone when it ends', async () => {
      const sendLimit = fx.app.get(ExportSendLimit, { strict: false });
      const before = sendLimit.maxSendMs;
      const warn = vi.spyOn(Logger.prototype, 'warn');
      // The limit covers the read and the send. Reading the rows and sending about 8 MB over loopback take a few
      // seconds at most, so 10 s is enough on a slow CI machine and short enough to wait past below.
      const limitMs = 10_000;
      sendLimit.maxSendMs = limitMs;
      try {
        const started = Date.now();
        const res = await send(bigBody(), undefined);
        const chunks: Buffer[] = [];
        await new Promise<void>((resolve, reject) => {
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', resolve);
          res.on('error', reject);
        });
        expect(res.statusCode).toBe(200);
        expect(res.complete).toBe(true);
        const bytes = Buffer.concat(chunks);
        expect(bytes.length).toBeGreaterThan(1_000_000);
        // The file ends with a whole row.
        expect(bytes.subarray(-2).toString()).toBe('\r\n');
        // Past the limit: the timer was cleared when the response closed, so nothing is cut and nothing logged.
        await new Promise((r) => setTimeout(r, Math.max(0, started + limitMs + 500 - Date.now())));
        expect(cutLines(warn)).toEqual([]);
        expect(slotTaken()).toBe(false);
      } finally {
        sendLimit.maxSendMs = before;
        warn.mockRestore();
      }
    }, 30_000);
  });

  // P2-COMPRESS: the export is a stream, and the compressor is put into its pipeline (docs/10 "Compression").
  it.each([
    ['br', brotliDecompressSync],
    ['gzip', gunzipSync],
  ] as const)(
    'the whole export through %s is the same file, and the slot is freed',
    async (encoding, decode) => {
      const body = JSON.stringify({
        series: Array.from({ length: 8 }, (_, i) => ({ assetId: asset, parameter: `p${i}` })),
        from: new Date(Date.now() - 7 * DAY + 60_000).toISOString(),
        to: new Date().toISOString(),
        resolution: '5m',
        compare: 'previous_period',
      });
      const download = (
        accept?: string,
      ): Promise<{ status: number; headers: IncomingMessage['headers']; bytes: Buffer }> =>
        new Promise((resolve, reject) => {
          const req = request(
            {
              host: '127.0.0.1',
              port,
              method: 'POST',
              path: '/v1/explorer/export',
              headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(body),
                ...(accept ? { 'accept-encoding': accept } : {}),
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (chunk: Buffer) => chunks.push(chunk));
              res.on('end', () =>
                resolve({
                  status: res.statusCode ?? 0,
                  headers: res.headers,
                  bytes: Buffer.concat(chunks),
                }),
              );
              res.on('error', reject);
            },
          );
          req.on('error', reject);
          req.end(body);
        });
      const freed = async (): Promise<boolean> => {
        const deadline = Date.now() + 10_000;
        while (slotTaken() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        return !slotTaken();
      };

      const plain = await download();
      expect(plain.status).toBe(200);
      expect(plain.headers['content-encoding']).toBeUndefined();
      // Several MB, and the byte order mark first.
      expect(plain.bytes.length).toBeGreaterThan(1_000_000);
      expect([...plain.bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      expect(await freed()).toBe(true);

      const res = await download(encoding);
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBe(encoding);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.headers['content-disposition']).toContain('attachment; filename="nexus-explorer-');
      expect(res.headers['cache-control']).toBe('no-store');
      // Random digits: smaller, but not by much.
      expect(res.bytes.length).toBeLessThan(plain.bytes.length);
      expect(res.bytes.length).toBeGreaterThan(500_000);
      expect(decode(res.bytes).equals(plain.bytes)).toBe(true);
      expect(await freed()).toBe(true);
    },
    60_000,
  );

  it.each(ACCEPTS)(
    'frees the export slot when the client leaves before the response headers are sent (L8, Accept-Encoding: %s)',
    async (accept) => {
      // Hold the export between "slot taken" and "first byte" until the client has gone: the service call is
      // wrapped (the real one still runs), so the abort lands before any header is written.
      const service = fx.app.get(ExplorerService, { strict: false });
      const original = service.exportCsv.bind(service);
      let entered!: () => void;
      const enteredP = new Promise<void>((r) => (entered = r));
      let proceed!: () => void;
      const proceedP = new Promise<void>((r) => (proceed = r));
      const spy = vi
        .spyOn(service, 'exportCsv')
        .mockImplementationOnce(async (...args: Parameters<ExplorerService['exportCsv']>) => {
          entered();
          await proceedP;
          return original(...args);
        });
      try {
        const body = JSON.stringify({
          series: [{ assetId: asset, parameter: 'p0' }],
          from: new Date(Date.now() - DAY).toISOString(),
          to: new Date().toISOString(),
          resolution: '1h',
        });
        let gotResponse = false;
        const req = request(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/v1/explorer/export',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              ...accepting(accept),
            },
          },
          () => {
            gotResponse = true;
          },
        );
        const closed = new Promise<void>((r) => req.once('close', () => r()));
        req.on('error', () => undefined); // the abort below is expected
        req.end(body);

        await enteredP;
        // The slot is held while the export is being prepared.
        expect(slotTaken()).toBe(true);
        // The client goes away before a single response byte.
        req.destroy();
        await closed;
        proceed();

        const deadline = Date.now() + 10_000;
        while (slotTaken() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(slotTaken()).toBe(false);
        expect(gotResponse).toBe(false);
        expect(spy).toHaveBeenCalledTimes(1);

        // The user can export again straight away (no 429).
        const again = await fx.post(
          '/v1/explorer/export',
          {
            series: [{ assetId: asset, parameter: 'p0' }],
            from: new Date(Date.now() - DAY).toISOString(),
            to: new Date().toISOString(),
            resolution: '1h',
          },
          'project_manager',
        );
        expect(again.statusCode).toBe(200);
      } finally {
        proceed();
        spy.mockRestore();
      }
    },
  );
});
