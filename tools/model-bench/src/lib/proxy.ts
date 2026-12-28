import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { Transform, type TransformCallback } from 'node:stream';

/**
 * A SLOW NETWORK FOR THE "MID PHONE" PROFILE, THE SAME FOR BOTH ROUTES.
 *
 * Chromium's own network throttling (DevTools) covers the page's requests but not the requests of its workers,
 * and the Autodesk viewer downloads the model in workers and over a WebSocket. So the browser is sent through
 * this small local proxy instead: every byte of every connection, to the bench's own server and to Autodesk
 * alike, passes one shared rate limit and gets the same delay.
 *
 * - Download and upload each have one budget for all connections together (a phone has one link).
 * - Every piece of data waits half the round-trip time in each direction.
 * - HTTPS and WebSocket connections are tunnels (CONNECT): the proxy sees only encrypted bytes.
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

  constructor(limit: RateLimit, delayMs: number) {
    super();
    this.#limit = limit;
    this.#delayMs = delayMs;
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
        this.push(slice);
      }
    });
    return this.#queue;
  }

  override _flush(done: TransformCallback): void {
    void this.#queue.then(() => done());
  }
}

export interface ThrottlingProxy {
  /** `http://127.0.0.1:<port>`, for Chromium's `--proxy-server`. */
  url: string;
  close(): Promise<void>;
}

export async function startThrottlingProxy(profile: NetworkProfile): Promise<ThrottlingProxy> {
  const down = new RateLimit(profile.downloadBps);
  const up = new RateLimit(profile.uploadBps);
  const half = profile.rttMs / 2;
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
        answer.pipe(new Shaper(down, half)).pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(new Shaper(up, half)).pipe(upstream);
  });

  server.on('connection', track);
  server.on('connect', (req, client: Socket, head: Buffer) => {
    const [host = '', port = '443'] = (req.url ?? '').split(':');
    const remote = connect(Number(port), host, () => {
      // The answer to CONNECT waits one round trip, as opening a connection does on a slow link.
      setTimeout(() => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) remote.write(head);
        client.pipe(new Shaper(up, half)).pipe(remote);
        remote.pipe(new Shaper(down, half)).pipe(client);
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
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
