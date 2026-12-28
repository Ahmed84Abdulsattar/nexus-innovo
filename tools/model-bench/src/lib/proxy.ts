import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { Transform, type TransformCallback } from 'node:stream';

/**
 * THE NETWORK OF A MEASUREMENT RUN, THE SAME FOR BOTH ROUTES: A SHAPED LINK, AND THE BYTE COUNT.
 *
 * Chromium's own network throttling (DevTools) covers the page's requests but not the requests of its workers,
 * and the Autodesk viewer downloads the model in workers and over a WebSocket. So the browser is sent through
 * this small local proxy instead: every byte of every connection, to the bench's own server and to Autodesk
 * alike, passes one shared rate limit and gets the same delay.
 *
 * - Download and upload each have one budget for all connections together (a phone has one link).
 * - Every piece of data waits half the round-trip time in each direction.
 * - HTTPS and WebSocket connections are tunnels (CONNECT): the proxy sees only encrypted bytes.
 * - EVERY PROFILE GOES THROUGH IT, the laptop too. So the bytes of a run are counted here, at one place, for
 *   both routes alike: per host, down and up, as they crossed the link (TLS and HTTP framing included, whatever
 *   the page, its workers or a WebSocket asked for). What the page itself saw (DevTools) is kept as a second
 *   opinion only: it misses what workers load.
 *
 * It listens on 127.0.0.1 and lives for one measurement run.
 */

export interface NetworkProfile {
  /** Bits per second, for all connections together. */
  downloadBps: number;
  uploadBps: number;
  /** Round-trip time in milliseconds. Half of it is added in each direction. */
  rttMs: number;
}

const SLICE_BYTES = 8 * 1024;

/** One shared budget: `take(bytes)` resolves when those bytes may pass. */
class RateLimit {
  #nextFree = 0;
  readonly #msPerByte: number;

  constructor(bitsPerSecond: number) {
    this.#msPerByte = 8000 / bitsPerSecond;
  }

  take(bytes: number): Promise<void> {
    const now = performance.now();
    const start = Math.max(now, this.#nextFree);
    this.#nextFree = start + bytes * this.#msPerByte;
    const wait = this.#nextFree - now;
    return wait <= 0.5 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** Delays each chunk by a fixed time, then lets it through the shared rate limit in small slices. */
class Shaper extends Transform {
  readonly #limit: RateLimit;
  readonly #delayMs: number;
  readonly #count: (bytes: number) => void;

  constructor(limit: RateLimit, delayMs: number, count: (bytes: number) => void) {
    super();
    this.#limit = limit;
    this.#delayMs = delayMs;
    this.#count = count;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    const release = performance.now() + this.#delayMs;
    // The next chunk is read while this one waits, so the delay is added once, not once per chunk.
    done();
    void this.#pass(chunk, release);
  }

  #queue: Promise<void> = Promise.resolve();

  #pass(chunk: Buffer, release: number): Promise<void> {
    this.#queue = this.#queue.then(async () => {
      const wait = release - performance.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      for (let offset = 0; offset < chunk.length; offset += SLICE_BYTES) {
        const slice = chunk.subarray(offset, offset + SLICE_BYTES);
        await this.#limit.take(slice.length);
        if (this.destroyed) return;
        this.#count(slice.length);
        this.push(slice);
      }
    });
    return this.#queue;
  }

  override _flush(done: TransformCallback): void {
    void this.#queue.then(() => done());
  }
}

/** Bytes that crossed the link for one host (`name:port`). */
export interface HostBytes {
  down: number;
  up: number;
}

export interface ThrottlingProxy {
  /** `http://127.0.0.1:<port>`, for Chromium's `--proxy-server`. */
  url: string;
  /** What has crossed since the last `resetUsage()`, by host. A copy. */
  usage(): Record<string, HostBytes>;
  resetUsage(): void;
  close(): Promise<void>;
}

export async function startThrottlingProxy(profile: NetworkProfile): Promise<ThrottlingProxy> {
  const down = new RateLimit(profile.downloadBps);
  const up = new RateLimit(profile.uploadBps);
  const half = profile.rttMs / 2;
  let usage = new Map<string, HostBytes>();
  /** A counter for one direction of one host. It follows `resetUsage()`: an open connection keeps counting. */
  const counter = (host: string, direction: keyof HostBytes) => (bytes: number) => {
    let entry = usage.get(host);
    if (!entry) usage.set(host, (entry = { down: 0, up: 0 }));
    entry[direction] += bytes;
  };
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  };

  const server: Server = createServer((req, res) => {
    // A plain http request (the bench's own server): forward it, shaping both directions.
    let target: URL;
    try {
      target = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (target.protocol !== 'http:') {
      res.writeHead(400).end();
      return;
    }
    const hostKey = `${target.hostname}:${target.port || 80}`;
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    const upstream = httpRequest(
      {
        host: target.hostname,
        port: target.port || 80,
        path: target.pathname + target.search,
        method: req.method,
        headers,
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(new Shaper(down, half, counter(hostKey, 'down'))).pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(new Shaper(up, half, counter(hostKey, 'up'))).pipe(upstream);
  });

  server.on('connection', track);
  server.on('connect', (req, client: Socket, head: Buffer) => {
    const [host = '', port = '443'] = (req.url ?? '').split(':');
    const hostKey = `${host}:${port}`;
    const remote = connect(Number(port), host, () => {
      // The answer to CONNECT waits one round trip, as opening a connection does on a slow link.
      setTimeout(() => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) remote.write(head);
        client.pipe(new Shaper(up, half, counter(hostKey, 'up'))).pipe(remote);
        remote.pipe(new Shaper(down, half, counter(hostKey, 'down'))).pipe(client);
      }, profile.rttMs);
    });
    track(remote);
    remote.on('error', () => client.destroy());
    client.on('error', () => remote.destroy());
    client.on('close', () => remote.destroy());
    // When the remote side ends, the client is ended by the pipe, after the bytes still waiting have passed.
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    usage: () => Object.fromEntries([...usage].map(([host, bytes]) => [host, { ...bytes }])),
    resetUsage: () => {
      usage = new Map();
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
