import { connect } from 'node:net';
import { isLocalHost } from './proxy.js';
import { median } from './stats.js';

/**
 * THE REAL LINK TO AUTODESK, UNSHAPED (review M1). Route A's bytes come from Autodesk over the real internet and
 * then cross the bench's proxy, so they pay the real distance to Autodesk ON TOP OF the profile's link. Route B's
 * bytes come from this machine and pay the profile's link plus the proxy's `originRttMs` (an estimate of the
 * distance to Azure UAE North). To read the two routes fairly, the result must say what the real distance was
 * on the day: so every session that measured route A also measures, straight from Node and not through the
 * proxy, the round trip to each Autodesk host it used and the download rate from one of them.
 *
 * Never run in CI (CI measures route B only, and asks Autodesk for nothing).
 */

export interface HostRoundTrip {
  /** `name:port`, as the proxy counted it. */
  host: string;
  /** The median time to open a TCP connection (one round trip), in milliseconds. `null` when none opened. */
  rttMs: number | null;
  samplesMs: number[];
  error?: string;
}

export interface Throughput {
  url: string;
  bytes: number | null;
  /** From the first byte of the body to the last. */
  ms: number | null;
  mbitPerSecond: number | null;
  error?: string;
}

export interface AutodeskLink {
  measuredAt: string;
  hosts: HostRoundTrip[];
  throughput: Throughput;
}

/**
 * A public file of Autodesk's that needs no token: the viewer's own script, which route A downloads on every
 * cold run. Its size changes with the viewer's version; the result keeps the bytes.
 */
export const AUTODESK_THROUGHPUT_URL =
  'https://developer.api.autodesk.com/modelderivative/v2/viewers/7.*/viewer3D.min.js';
/** Used when no route A run counted a host (every run failed early). */
export const AUTODESK_DEFAULT_HOST = 'developer.api.autodesk.com:443';

function splitHost(hostKey: string): { name: string; port: number } {
  const cut = hostKey.lastIndexOf(':');
  if (cut <= 0) return { name: hostKey, port: 443 };
  return { name: hostKey.slice(0, cut), port: Number(hostKey.slice(cut + 1)) || 443 };
}

/** Times `samples` TCP connections to `name:port`, one after the other. Each opening is one round trip. */
export async function tcpRoundTrip(
  hostKey: string,
  samples = 5,
  timeoutMs = 5000,
): Promise<HostRoundTrip> {
  const { name, port } = splitHost(hostKey);
  const samplesMs: number[] = [];
  let error: string | undefined;
  for (let i = 0; i < samples; i++) {
    try {
      samplesMs.push(
        await new Promise<number>((resolve, reject) => {
          const start = performance.now();
          const socket = connect(port, name);
          const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error(`no connection in ${timeoutMs} ms`));
          }, timeoutMs);
          socket.once('connect', () => {
            clearTimeout(timer);
            const ms = performance.now() - start;
            socket.destroy();
            resolve(ms);
          });
          socket.once('error', (failure) => {
            clearTimeout(timer);
            socket.destroy();
            reject(failure);
          });
        }),
      );
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    }
  }
  const middle = median(samplesMs);
  return {
    host: `${name}:${port}`,
    rttMs: middle === null ? null : Math.round(middle * 10) / 10,
    samplesMs: samplesMs.map((ms) => Math.round(ms * 10) / 10),
    ...(error !== undefined && samplesMs.length < samples ? { error } : {}),
  };
}

/** Downloads `url` once, straight (no proxy), and reports the rate of its body. Nothing is kept. */
export async function downloadThroughput(url: string, timeoutMs = 60_000): Promise<Throughput> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return { url, bytes: null, ms: null, mbitPerSecond: null, error: `HTTP ${response.status}` };
    }
    const reader = response.body.getReader();
    let bytes = 0;
    let start: number | null = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      start ??= performance.now();
      bytes += value.byteLength;
    }
    const ms = start === null ? 0 : performance.now() - start;
    return {
      url,
      bytes,
      ms: Math.round(ms),
      mbitPerSecond: ms > 0 ? Math.round(((bytes * 8) / (ms / 1000) / 1e6) * 10) / 10 : null,
    };
  } catch (failure) {
    return {
      url,
      bytes: null,
      ms: null,
      mbitPerSecond: null,
      error: failure instanceof Error ? failure.message : String(failure),
    };
  }
}

/** The hosts of route A's runs that are not this machine: what the real link is measured to. */
export function remoteHosts(hostKeys: Iterable<string>): string[] {
  const hosts = new Set<string>();
  for (const key of hostKeys) if (!isLocalHost(splitHost(key).name)) hosts.add(key);
  return [...hosts].sort();
}

export async function measureAutodeskLink(
  hostKeys: Iterable<string>,
  throughputUrl = AUTODESK_THROUGHPUT_URL,
): Promise<AutodeskLink> {
  const hosts = remoteHosts(hostKeys);
  const measured: HostRoundTrip[] = [];
  for (const host of hosts.length > 0 ? hosts : [AUTODESK_DEFAULT_HOST])
    measured.push(await tcpRoundTrip(host));
  return {
    measuredAt: new Date().toISOString(),
    hosts: measured,
    throughput: await downloadThroughput(throughputUrl),
  };
}
