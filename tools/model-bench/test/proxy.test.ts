import { createServer, request, type Server } from 'node:http';
import { connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startThrottlingProxy, type ThrottlingProxy } from '../src/lib/proxy.js';

const PAYLOAD = Buffer.alloc(100_000, 7);
let origin: Server;
let originPort: number;
let proxy: ThrottlingProxy;

beforeAll(async () => {
  origin = createServer((req, res) => {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'x-seen-path': req.url ?? '',
    });
    res.end(PAYLOAD);
  });
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
  originPort = (origin.address() as { port: number }).port;
  // 100 kB at 2 Mbit/s is 0.4 s. A round trip of 100 ms adds 50 ms each way.
  proxy = await startThrottlingProxy({ downloadBps: 2_000_000, uploadBps: 2_000_000, rttMs: 100 });
});
afterAll(async () => {
  await proxy.close();
  await new Promise((resolve) => origin.close(resolve));
});

function throughProxy(
  target: string,
): Promise<{ status: number; body: Buffer; ms: number; seenPath: string }> {
  const { hostname, port } = new URL(proxy.url);
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const req = request(
      { host: hostname, port, path: target, headers: { host: new URL(target).host } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks),
            ms: performance.now() - start,
            seenPath: String(res.headers['x-seen-path']),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('the proxy every measurement run goes through', () => {
  it('passes a plain request on unchanged, slowed to the download rate and the round-trip time', async () => {
    const answer = await throughProxy(`http://127.0.0.1:${originPort}/models/demo/model.frag?v=1`);
    expect(answer.status).toBe(200);
    expect(answer.seenPath).toBe('/models/demo/model.frag?v=1');
    expect(answer.body.equals(PAYLOAD)).toBe(true);
    // 400 ms of transfer and 100 ms of delay, less the first slice, with room for a busy machine.
    expect(answer.ms).toBeGreaterThan(400);
    expect(answer.ms).toBeLessThan(5000);
  });

  it('counts the bytes that crossed, by host, and starts again from nothing when asked', async () => {
    proxy.resetUsage();
    expect(proxy.usage()).toEqual({});
    await throughProxy(`http://127.0.0.1:${originPort}/one`);
    const host = `127.0.0.1:${originPort}`;
    expect(proxy.usage()).toEqual({ [host]: { down: PAYLOAD.length, up: 0 } });
    await throughProxy(`http://127.0.0.1:${originPort}/two`);
    expect(proxy.usage()[host]?.down).toBe(2 * PAYLOAD.length);
    // What `usage()` gives is a copy: changing it changes nothing.
    const copy = proxy.usage();
    (copy[host] as { down: number }).down = 0;
    expect(proxy.usage()[host]?.down).toBe(2 * PAYLOAD.length);
    proxy.resetUsage();
    expect(proxy.usage()).toEqual({});
  });

  it('shares one budget between connections: two downloads take about twice as long as one', async () => {
    const start = performance.now();
    const both = await Promise.all([
      throughProxy(`http://127.0.0.1:${originPort}/a`),
      throughProxy(`http://127.0.0.1:${originPort}/b`),
    ]);
    expect(both.every((answer) => answer.body.equals(PAYLOAD))).toBe(true);
    expect(performance.now() - start).toBeGreaterThan(750);
  });

  it('tunnels a CONNECT (HTTPS, WebSocket) byte for byte, after one round trip', async () => {
    const { hostname, port } = new URL(proxy.url);
    proxy.resetUsage();
    const start = performance.now();
    const text = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), hostname, () => {
        socket.write(
          `CONNECT 127.0.0.1:${originPort} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\n\r\n`,
        );
      });
      let received = '';
      let established = false;
      socket.on('data', (chunk: Buffer) => {
        received += chunk.toString('latin1');
        if (!established && received.includes('\r\n\r\n')) {
          established = true;
          expect(received.startsWith('HTTP/1.1 200')).toBe(true);
          expect(performance.now() - start).toBeGreaterThan(90);
          received = '';
          socket.write(
            `GET /tunnel HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`,
          );
        }
      });
      socket.on('end', () => resolve(received));
      socket.on('close', () => resolve(received));
      socket.on('error', reject);
    });
    expect(text.startsWith('HTTP/1.1 200')).toBe(true);
    expect(text.length).toBeGreaterThan(PAYLOAD.length);
    // A tunnel is counted in both directions, as the bytes it carried: the request up, the whole answer down.
    const tunnel = proxy.usage()[`127.0.0.1:${originPort}`];
    expect(tunnel?.down).toBe(text.length);
    expect(tunnel?.up).toBeGreaterThan(40);
    expect(tunnel?.up).toBeLessThan(200);
  });

  it('refuses what is not a proxy request', async () => {
    const { hostname, port } = new URL(proxy.url);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: hostname, port, path: '/not-absolute' }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(400);
  });
});
