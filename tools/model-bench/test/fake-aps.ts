import type { FetchLike } from '../src/lib/aps.js';

/**
 * A FAKE AUTODESK for the tests of route A's one-time step: the token address, the bucket, the signed upload,
 * the conversion job and the manifest, as the APS documentation describes them. It keeps every request it got,
 * so a test can check what was sent and that no secret went where it should not.
 */
export interface SeenRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
  bodyBytes: number;
}

export interface FakeAps {
  fetch: FetchLike;
  requests: SeenRequest[];
  /** Manifest answers still to give, in order; the last one repeats. Empty: 404. */
  manifests: { status: string; progress: string; derivatives?: unknown[] }[];
  /** SVF2 conversions started. */
  jobs: number;
  /** IFC exports started. */
  ifcJobs: number;
  /** How many times signed upload addresses were asked for. */
  signedRequests: { parts: number; firstPart: number; uploadKey: string | null }[];
  /** The bytes the CDN gives for a derivative download. */
  derivativeFile: Uint8Array;
  /** The download address the answer of `signedcookies` gives. Autodesk's CDN unless a test changes it. */
  downloadUrl: string;
  /** When set, a request whose address matches never answers: it ends only when its signal aborts it. */
  hang: RegExp | null;
  uploadedBytes: number;
  bucketExists: boolean;
  failNext: { match: RegExp; status: number; body?: string } | null;
}

export const FAKE_TOKEN = 'fake-access-token-not-a-secret';

export function fakeAps(base = 'https://developer.api.autodesk.com'): FakeAps {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const state: FakeAps = {
    requests: [],
    manifests: [],
    jobs: 0,
    ifcJobs: 0,
    signedRequests: [],
    derivativeFile: new Uint8Array(),
    downloadUrl: 'https://cdn.derivative.autodesk.com/fake/output/model.ifc',
    hang: null,
    uploadedBytes: 0,
    bucketExists: false,
    failNext: null,
    fetch: async (url, init = {}) => {
      const method = init.method ?? 'GET';
      const headers = Object.fromEntries(
        Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      );
      const body = init.body;
      const bodyBytes =
        typeof body === 'string' ? body.length : body instanceof Uint8Array ? body.length : 0;
      state.requests.push({
        method,
        url,
        headers,
        body: typeof body === 'string' ? body : null,
        bodyBytes,
      });

      if (state.hang?.test(url)) {
        return new Promise<Response>((_, reject) => {
          const signal = init.signal;
          if (!signal) return;
          const abort = () => reject(signal.reason as Error);
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        });
      }
      if (state.failNext?.match.test(url)) {
        const { status, body: text } = state.failNext;
        state.failNext = null;
        return new Response(text ?? 'the answer of Autodesk, which must not be quoted', { status });
      }
      if (method === 'POST' && url === `${base}/authentication/v2/token`) {
        return json(200, { access_token: FAKE_TOKEN, token_type: 'Bearer', expires_in: 3599 });
      }
      if (method === 'POST' && url === `${base}/oss/v2/buckets`) {
        if (state.bucketExists) return json(409, { reason: 'Bucket already exists' });
        state.bucketExists = true;
        return json(200, {});
      }
      const signed = /\/oss\/v2\/buckets\/([^/]+)\/objects\/([^/]+)\/signeds3upload(\?.*)?$/.exec(
        url,
      );
      if (signed && method === 'GET') {
        const query = new URLSearchParams((signed[3] ?? '').slice(1));
        const parts = Number(query.get('parts') ?? 1);
        const firstPart = Number(query.get('firstPart') ?? 1);
        const uploadKey = query.get('uploadKey');
        state.signedRequests.push({ parts, firstPart, uploadKey });
        // As Autodesk: at most 25 addresses in one answer, and a later request must name the upload.
        if (parts > 25) return json(400, { reason: 'too many parts' });
        if (firstPart > 1 && uploadKey !== 'upload-key-1')
          return json(400, { reason: 'no upload' });
        return json(200, {
          uploadKey: 'upload-key-1',
          urls: Array.from(
            { length: parts },
            (_, i) => `https://fake-bucket.s3.amazonaws.com/part-${firstPart + i}?sig=x`,
          ),
        });
      }
      if (method === 'PUT' && url.startsWith('https://fake-bucket.s3.amazonaws.com/')) {
        state.uploadedBytes += bodyBytes;
        return new Response('', { status: 200 });
      }
      if (signed && method === 'POST') {
        return json(200, {
          objectId: `urn:adsk.objects:os.object:${signed[1]}/${decodeURIComponent(signed[2] ?? '')}`,
        });
      }
      if (
        method === 'POST' &&
        /\/modelderivative\/v2(\/regions\/eu)?\/designdata\/job$/.test(url)
      ) {
        const wanted = JSON.parse(typeof body === 'string' ? body : '{}') as {
          output?: { formats?: { type?: string }[] };
        };
        if (wanted.output?.formats?.[0]?.type === 'ifc') state.ifcJobs += 1;
        else state.jobs += 1;
        return json(200, { result: 'created' });
      }
      if (
        method === 'GET' &&
        /\/designdata\/[A-Za-z0-9_-]+\/manifest\/[^/]+\/signedcookies$/.test(url)
      ) {
        const headers = new Headers({ 'content-type': 'application/json' });
        headers.append(
          'set-cookie',
          'CloudFront-Policy=policy-value; Domain=cdn.derivative.autodesk.com; Path=/',
        );
        headers.append(
          'set-cookie',
          'CloudFront-Key-Pair-Id=key-pair; Domain=cdn.derivative.autodesk.com; Path=/',
        );
        headers.append(
          'set-cookie',
          'CloudFront-Signature=signature-value; Domain=cdn.derivative.autodesk.com; Path=/',
        );
        return new Response(
          JSON.stringify({
            url: state.downloadUrl,
            size: state.derivativeFile.length,
          }),
          { status: 200, headers },
        );
      }
      if (method === 'GET' && url.startsWith('https://cdn.derivative.autodesk.com/')) {
        return new Response(state.derivativeFile, { status: 200 });
      }
      if (method === 'GET' && /\/designdata\/[A-Za-z0-9_-]+\/manifest$/.test(url)) {
        const next = state.manifests.length > 1 ? state.manifests.shift() : state.manifests[0];
        return next ? json(200, next) : json(404, { diagnostic: 'not found' });
      }
      return new Response('unexpected request', { status: 500 });
    },
  };
  return state;
}
