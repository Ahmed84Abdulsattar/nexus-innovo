import {
  AUTODESK_API_ORIGIN,
  AUTODESK_TOKEN_URL,
  SIGNED_HOST_SUFFIXES,
} from '../../../../packages/connectors/autodesk-forma/src/endpoints.js';
import { pathClass } from './shared/checks.js';

/**
 * THE SPIKE'S NETWORK, READ-ONLY BY CONSTRUCTION (P2-41a-PREP). Every request of `spike:find` and `spike:measure`, the
 * connector's own included, goes through this `fetch`:
 *
 * - It sends only GET and HEAD, and one POST: the token exchange (`AUTODESK_TOKEN_URL`). Anything else is refused
 *   before it is sent, so no read of the spike can write, upload or start a job at Autodesk (the upload route,
 *   `spike:prepare`, does not use it).
 * - It counts every request by class (the cost of one read per model version, Q527 and Q681 item 6) and keeps the
 *   rate-limit headers Autodesk answers with (Q499).
 * - It keeps a copy of the bodies of the manifest and of the derivative files (the level data, the `.svf` pack), so the
 *   spike can show what Autodesk really sent next to what the connector made of it. Never the token answer, never a
 *   signed address's answer, and never a header.
 */

export interface RecordedRequest {
  method: string;
  /** The host and the first segments of the path: no id, no query, nothing of a token or a signature. */
  pathClass: string;
  kind: RequestKind;
  status: number | null;
  ms: number;
}

export type RequestKind =
  | 'token'
  | 'manifest'
  | 'derivative_address'
  | 'derivative_file'
  | 'metadata'
  | 'oss'
  | 'data_management'
  | 'other';

export class ReadOnlyViolation extends Error {
  override readonly name = 'ReadOnlyViolation';
  constructor(method: string) {
    super(`The spike reads only: a ${method} request was refused before it was sent.`);
  }
}

export interface Recorder {
  fetch: typeof fetch;
  requests: RecordedRequest[];
  /** Bodies kept: `manifest` (the last one), and the derivative files by the last part of their path. */
  bodies: Map<string, Buffer>;
  /** The derivative files in the order they were asked for (filled once `settle` resolves). */
  files: { name: string; bytes: Buffer | null }[];
  rateLimitHeaders: Record<string, string>;
  /** The number of requests so far, for `since`. */
  mark(): number;
  since(mark: number): RecordedRequest[];
  /** Resolves when every copy of a body has been taken. */
  settle(): Promise<void>;
}

export function kindOf(address: string, method: string): RequestKind {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return 'other';
  }
  if (method === 'POST' && address.split('?')[0] === AUTODESK_TOKEN_URL) return 'token';
  const path = url.pathname;
  // A signed address of Autodesk's storage (`SIGNED_HOST_SUFFIXES`): a derivative file.
  if (
    url.origin !== AUTODESK_API_ORIGIN &&
    SIGNED_HOST_SUFFIXES.some((end) => url.hostname.endsWith(end))
  ) {
    return 'derivative_file';
  }
  if (/\/designdata\/[^/]+\/manifest\/[^/]+\/signedcookies$/.test(path))
    return 'derivative_address';
  if (/\/designdata\/[^/]+\/manifest$/.test(path)) return 'manifest';
  if (/\/designdata\/[^/]+\/metadata/.test(path)) return 'metadata';
  if (path.startsWith('/oss/')) return 'oss';
  if (path.startsWith('/project/') || path.startsWith('/data/')) return 'data_management';
  return 'other';
}

const MAX_KEPT_BODY = 64 * 1024 * 1024;

export function createRecorder(inner: typeof fetch = fetch): Recorder {
  const requests: RecordedRequest[] = [];
  const bodies = new Map<string, Buffer>();
  const files: { name: string; bytes: Buffer | null }[] = [];
  const rateLimitHeaders: Record<string, string> = {};
  const copies: Promise<void>[] = [];

  const recording = (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    const address =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const kind = kindOf(address, method);
    if (!(method === 'GET' || method === 'HEAD' || (method === 'POST' && kind === 'token'))) {
      throw new ReadOnlyViolation(method);
    }
    const started = performance.now();
    const entry: RecordedRequest = {
      method,
      pathClass: pathClass(address),
      kind,
      status: null,
      ms: 0,
    };
    requests.push(entry);
    let response: Response;
    try {
      response = await inner(input, init);
    } finally {
      entry.ms = Math.round(performance.now() - started);
    }
    entry.status = response.status;
    response.headers.forEach((value, name) => {
      if (/ratelimit|retry-after/i.test(name)) rateLimitHeaders[name.toLowerCase()] = value;
    });
    if (response.ok && (kind === 'manifest' || kind === 'derivative_file')) {
      const key =
        kind === 'manifest'
          ? 'manifest'
          : decodeURIComponent(new URL(address).pathname.split('/').pop() ?? 'file');
      const slot = { name: key, bytes: null as Buffer | null };
      if (kind === 'derivative_file') files.push(slot);
      // A copy: the connector reads the original as it always does.
      copies.push(
        response
          .clone()
          .arrayBuffer()
          .then((bytes) => {
            if (bytes.byteLength > MAX_KEPT_BODY) return;
            slot.bytes = Buffer.from(bytes);
            bodies.set(key, slot.bytes);
          })
          .catch(() => undefined),
      );
    }
    return response;
  }) as typeof fetch;

  return {
    fetch: recording,
    requests,
    bodies,
    files,
    rateLimitHeaders,
    mark: () => requests.length,
    since: (mark) => requests.slice(mark),
    settle: async () => {
      await Promise.all(copies);
    },
  };
}

/** Requests by kind, for the record. */
export function countByKind(requests: readonly RecordedRequest[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const request of requests) out[request.kind] = (out[request.kind] ?? 0) + 1;
  return out;
}
