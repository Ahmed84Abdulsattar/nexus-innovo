import { createServer, request, type Server } from 'node:http';
import { connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ORIGIN_RTT_MS,
  isAllowedProxyTarget,
  isLocalHost,
  parseConnectTarget,
  RateLimit,
  SAMPLE_HOST,
  startThrottlingProxy,
  type ThrottlingProxy,
} from '../src/lib/proxy.js';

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

  it('gives the local origin (route B) its extra round trip, 20 ms unless told otherwise', () => {
    expect(DEFAULT_ORIGIN_RTT_MS).toBe(20);
    expect(proxy.originRttMs).toBe(20);
    for (const host of ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]', 'LOCALHOST'])
      expect(isLocalHost(host), host).toBe(true);
    for (const host of [
      'developer.api.autodesk.com',
      'cdn.derivative.autodesk.com',
      '10.0.0.1',
      'localhost.example',
      // A name, not an address: it only starts like one (P2-SEC re-check).
      '127.attacker.example',
      '127.0.0.1.attacker.example',
      '127.0.0',
      '127',
    ])
      expect(isLocalHost(host), host).toBe(false);
  });
});

describe('the local origin stands in for Nexus in Azure UAE North (review M1)', () => {
  /** Milliseconds until the proxy answers a CONNECT to the local origin. */
  async function connectTime(tunnel: ThrottlingProxy): Promise<number> {
    const { hostname, port } = new URL(tunnel.url);
    const start = performance.now();
    await new Promise<void>((resolve, reject) => {
      const socket = connect(Number(port), hostname, () => {
        socket.write(`CONNECT 127.0.0.1:${originPort} HTTP/1.1\r\nHost: x\r\n\r\n`);
      });
      socket.on('data', () => {
        socket.destroy();
        resolve();
      });
      socket.on('error', reject);
    });
    return performance.now() - start;
  }

  it('adds the origin round trip to a connection to this machine', async () => {
    const near = await startThrottlingProxy(
      { downloadBps: 1e9, uploadBps: 1e9, rttMs: 0 },
      { originRttMs: 0 },
    );
    const far = await startThrottlingProxy(
      { downloadBps: 1e9, uploadBps: 1e9, rttMs: 0 },
      { originRttMs: 250 },
    );
    try {
      expect(far.originRttMs).toBe(250);
      expect(await connectTime(far)).toBeGreaterThan(240);
      expect(await connectTime(near)).toBeLessThan(240);
    } finally {
      await near.close();
      await far.close();
    }
  });
});

describe('the shared rate limit (review L3)', () => {
  it('forgets what an earlier run left queued when it is reset', async () => {
    const limit = new RateLimit(8_000_000); // 1 MB/s
    void limit.take(400_000); // 0.4 s of queue
    const start = performance.now();
    limit.reset();
    await limit.take(1000);
    expect(performance.now() - start).toBeLessThan(150);
    // Without the reset, the queue is waited for.
    void limit.take(400_000);
    const queued = performance.now();
    await limit.take(1000);
    expect(performance.now() - queued).toBeGreaterThan(300);
  });
});

describe('where the proxy may connect (P2-SEC item 9)', () => {
  it('allows this machine on any port, and Autodesk and the sample host on 443 only', () => {
    expect(SAMPLE_HOST).toBe('media.githubusercontent.com');
    const allowed: [string, number][] = [
      ['localhost', 5173],
      ['127.0.0.1', 8443],
      ['[::1]', 443],
      ['developer.api.autodesk.com', 443],
      ['cdn.derivative.autodesk.com', 443],
      ['Developer.API.Autodesk.com', 443],
      ['media.githubusercontent.com', 443],
    ];
    for (const [host, port] of allowed) expect(isAllowedProxyTarget(host, port), host).toBe(true);
    const refused: [string, number][] = [
      ['developer.api.autodesk.com', 80],
      ['developer.api.autodesk.com', 8443],
      ['media.githubusercontent.com', 22],
      ['autodesk.com.example.com', 443],
      ['notautodesk.com', 443],
      ['example.com', 443],
      ['github.com', 443],
      ['fake-bucket.s3.amazonaws.com', 443],
      ['10.0.0.1', 443],
      ['169.254.169.254', 443],
      ['[fe80::1]', 443],
      ['127.attacker.example', 443],
      ['127.attacker.example', 8080],
      ['localhost', 0],
      ['localhost', 70_000],
    ];
    for (const [host, port] of refused)
      expect(isAllowedProxyTarget(host, port), `${host}:${port}`).toBe(false);
  });

  it('reads host:port from a CONNECT line, and nothing else', () => {
    expect(parseConnectTarget('cdn.derivative.autodesk.com:443')).toEqual({
      host: 'cdn.derivative.autodesk.com',
      port: 443,
    });
    expect(parseConnectTarget('[::1]:8443')).toEqual({ host: '[::1]', port: 8443 });
    for (const bad of ['', 'example.com', ':443', 'a b:443', 'user@example.com:443', 'x:443:1'])
      expect(parseConnectTarget(bad), bad).toBeNull();
  });

  it('answers 403 to a CONNECT or a plain request for another host, and opens no connection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const guarded = await startThrottlingProxy({ downloadBps: 1e9, uploadBps: 1e9, rttMs: 0 });
    try {
      const { hostname, port } = new URL(guarded.url);
      for (const target of [
        'example.invalid:443',
        '10.0.0.1:443',
        'developer.api.autodesk.com:80',
      ]) {
        const answer = await new Promise<string>((resolve, reject) => {
          const socket = connect(Number(port), hostname, () => {
            socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
          });
          let received = '';
          socket.on('data', (chunk: Buffer) => (received += chunk.toString('latin1')));
          socket.on('close', () => resolve(received));
          socket.on('error', reject);
        });
        expect(answer.startsWith('HTTP/1.1 403'), target).toBe(true);
      }
      const plain = await new Promise<number>((resolve, reject) => {
        const req = request(
          {
            host: hostname,
            port,
            path: 'http://example.invalid/x',
            headers: { host: 'example.invalid' },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect(plain).toBe(403);
      // Nothing crossed the link, and each refused target was said once.
      expect(guarded.usage()).toEqual({});
      expect(warn).toHaveBeenCalledTimes(4);
    } finally {
      warn.mockRestore();
      await guarded.close();
    }
  });
});
