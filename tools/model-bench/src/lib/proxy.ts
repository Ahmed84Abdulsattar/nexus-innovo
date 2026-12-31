import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect, isIP, type Socket } from 'node:net';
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
 * - THE LOCAL ORIGIN IS NOT ON THIS MACHINE IN THE PRODUCT. Route B's files come from the bench's own server on
 *   localhost; in the product they would come from Nexus in Azure UAE North. So a connection to localhost gets
 *   `originRttMs` more round trip than the profile's (default 20 ms, an ESTIMATE until a real round trip from a
 *   site to UAE North is measured: Q550). Route A's connections go to Autodesk over the real internet, so they
 *   already pay the real distance on top of the profile: that asymmetry is written into every result and into
 *   the report (section 4, fairness note 11).
 *
 * - IT CONNECTS ONLY TO THIS MACHINE, AUTODESK AND THE SAMPLE HOST (`isAllowedProxyTarget`), and for the spike page
 *   alone the one basemap tile host (`SPIKE_BASEMAP_HOST`); anything else gets 403.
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

/** The extra round trip of the local origin (route B), standing in for Nexus in Azure UAE North. An estimate. */
export const DEFAULT_ORIGIN_RTT_MS = 20;

export interface ProxyOptions {
  /** Added to the profile's round trip for connections to this machine (`localhost`, `127.0.0.1`, `::1`). */
  originRttMs?: number;
  /**
   * More hosts the proxy may connect to, on port 443, by exact name. ONLY THE SPIKE PAGE passes one (P2-41a-PREP):
   * ArcGIS's World Imagery tile host for the satellite check S10(b) (`SPIKE_BASEMAP_HOST`). A measurement run of the
   * bake-off passes none.
   */
  extraHosts?: readonly string[];
}

/**
 * A host of this machine: the bench's own server, which stands in for Nexus. Only `localhost`, `::1`, or an IPv4
 * literal in 127/8: a NAME that starts with `127.` (`127.attacker.example`) is somebody else's host (P2-SEC).
 */
export function isLocalHost(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase();
  return name === 'localhost' || name === '::1' || (isIP(name) === 4 && name.startsWith('127.'));
}

/**
 * The one host of the public samples (`samples.ts`). The browser of a run does not load it today; it is allowed so
 * that a page that opens a sample straight from there still works through the proxy.
 */
export const SAMPLE_HOST = 'media.githubusercontent.com';

/**
 * WHERE THE PROXY MAY CONNECT (P2-SEC item 9): the bench's own server on this machine, on any port; Autodesk
 * (`autodesk.com` and its subdomains: the viewer, the API, the derivative CDN) and the sample host, on port 443
 * only. Anything else is refused with 403, so a page of a run cannot use the proxy to reach another host, and the
 * proxy is no open relay for another program of this machine. An IP address other than this machine's never
 * passes: a name is needed to tell an Autodesk host. Exported for its test.
 */
export function isAllowedProxyTarget(
  host: string,
  port: number,
  extraHosts: readonly string[] = [],
): boolean {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return false;
  if (isLocalHost(host)) return true;
  const name = host.toLowerCase();
  if (port !== 443) return false;
  if (extraHosts.some((extra) => extra.toLowerCase() === name)) return true;
  return name === SAMPLE_HOST || name === 'autodesk.com' || name.endsWith('.autodesk.com');
}

/**
 * THE ONE HOST THE SPIKE PAGE ADDS (P2-41a-PREP): ArcGIS's public World Imagery tiles, for the satellite check
 * S10(b). Keyless tiles, read by the page's own few lines (no ArcGIS SDK is loaded): this host and no other ArcGIS
 * one (not the SDK's CDN, not the portal, not the fonts or the geocoder). Kept in step with `src/spike/shared/geo.ts`.
 */
export const SPIKE_BASEMAP_HOST = 'server.arcgisonline.com';

/** `host:port` of a CONNECT line, or null when it is not one. `[::1]:443` keeps its brackets in `host`. */
export function parseConnectTarget(target: string): { host: string; port: number } | null {
  const match = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(target);
  if (!match) return null;
  return { host: match[1]!, port: Number(match[2]) };
}

const SLICE_BYTES = 8 * 1024;

/** One shared budget: `take(bytes)` resolves when those bytes may pass. Exported for its test. */
export class RateLimit {
  #nextFree = 0;
  readonly #msPerByte: number;

  constructor(bitsPerSecond: number) {
    this.#msPerByte = 8000 / bitsPerSecond;
  }

  /** Forgets the bytes still queued from an earlier run, so a new run starts with an empty link. */
  reset(): void {
    this.#nextFree = 0;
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
        // A closed connection takes no more of the shared budget: checked before and after the wait.
        if (this.destroyed) return;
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
  /** The extra round trip given to the local origin, in milliseconds. */
  originRttMs: number;
  /** What has crossed since the last `resetUsage()`, by host. A copy. */
  usage(): Record<string, HostBytes>;
  /** Starts a new count, and empties both rate limits of what an earlier run left queued. */
  resetUsage(): void;
  /** Every `host:port` it refused, once each: for the spike's host list (Q438). */
  refused(): string[];
  close(): Promise<void>;
}

export async function startThrottlingProxy(
  profile: NetworkProfile,
  options: ProxyOptions = {},
): Promise<ThrottlingProxy> {
  const down = new RateLimit(profile.downloadBps);
  const up = new RateLimit(profile.uploadBps);
  const originRttMs = Math.max(0, options.originRttMs ?? DEFAULT_ORIGIN_RTT_MS);
  /** The round trip of a connection to this host: the profile's, plus the origin's for this machine. */
  const rttOf = (host: string) => profile.rttMs + (isLocalHost(host) ? originRttMs : 0);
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

  /** Each refused target is said once on the console, so a real run that needs another host says which. */
  const refused = new Set<string>();
  const refuse = (target: string) => {
    if (refused.has(target)) return;
    refused.add(target);
    console.warn(`proxy: refused ${target} (not this machine, Autodesk or an allowed host)`);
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
    // Plain http goes to the bench's own server only: Autodesk and the sample host are reached over CONNECT.
    if (!isLocalHost(target.hostname)) {
      refuse(`${target.hostname}:${target.port || 80}`);
      res.writeHead(403).end();
      return;
    }
    const hostKey = `${target.hostname}:${target.port || 80}`;
    const half = rttOf(target.hostname) / 2;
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
    const target = parseConnectTarget(req.url ?? '');
    if (!target || !isAllowedProxyTarget(target.host, target.port, options.extraHosts)) {
      refuse(target ? `${target.host}:${target.port}` : '(not host:port)');
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const { host, port } = target;
    const hostKey = `${host}:${port}`;
    const rtt = rttOf(host);
    const half = rtt / 2;
    const remote = connect(port, host.replace(/^\[|\]$/g, ''), () => {
      // The answer to CONNECT waits one round trip, as opening a connection does on a slow link.
      setTimeout(() => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) remote.write(head);
        client.pipe(new Shaper(up, half, counter(hostKey, 'up'))).pipe(remote);
        remote.pipe(new Shaper(down, half, counter(hostKey, 'down'))).pipe(client);
      }, rtt);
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
    originRttMs,
    usage: () => Object.fromEntries([...usage].map(([host, bytes]) => [host, { ...bytes }])),
    resetUsage: () => {
      usage = new Map();
      down.reset();
      up.reset();
    },
    refused: () => [...refused],
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
