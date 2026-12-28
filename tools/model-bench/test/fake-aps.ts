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
  manifests: { status: string; progress: string }[];
  jobs: number;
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
      const signed =
        /\/oss\/v2\/buckets\/([^/]+)\/objects\/([^/]+)\/signeds3upload(\?parts=(\d+).*)?$/.exec(
          url,
        );
      if (signed && method === 'GET') {
        const parts = Number(signed[4]);
        return json(200, {
          uploadKey: 'upload-key-1',
          urls: Array.from(
            { length: parts },
            (_, i) => `https://fake-bucket.s3.amazonaws.com/part-${i + 1}?sig=x`,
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
        state.jobs += 1;
        return json(200, { result: 'created' });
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
