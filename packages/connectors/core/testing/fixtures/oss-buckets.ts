import { createHash } from 'node:crypto';
import {
  AUTODESK_SHAPED_AEC_MODEL_DATA,
  AUTODESK_SHAPED_MANIFEST,
  AUTODESK_SHAPED_MANIFEST_FAILED,
  AUTODESK_SHAPED_MANIFEST_IN_PROGRESS,
} from './autodesk-viewer.js';

/**
 * A SYNTHETIC FORGE (OSS) TEST KIT (P2-OSS): buckets of uploaded objects and Autodesk's answers about them, served
 * by a `fetch` that never touches the network. The Forge bucket connector (`autodesk_oss`) runs on it in its own
 * package and in the worker's database test, so the real worker steps read, translate and show a bucket file.
 *
 * Shaped like the pages read on 2026-12-30 (`buckets/:bucketKey/objects`, `objects/:objectKey/details`, the
 * manifest, `designdata/job`); every bucket, key, sha1, token and date is made up. It checks what a real Autodesk
 * would refuse in the ways that matter here:
 * - the bucket pages are "App only": a token of the service account (the JWT grant) gets 403;
 * - the job needs `data:write`: a token without it gets 403;
 * - a list page holds at most 100 objects and says only that a next one exists (`next`).
 * It records every request, so a test can say which calls were made and that only the job was not a GET.
 */

export const OSS_FAKE_API_ORIGIN = 'https://developer.api.autodesk.com';
export const OSS_FAKE_TOKEN_URL = `${OSS_FAKE_API_ORIGIN}/authentication/v2/token`;
export const OSS_FAKE_JOB_URL = `${OSS_FAKE_API_ORIGIN}/modelderivative/v2/designdata/job`;
/** Hosts of the forms the connector's allow-list takes. Nothing is sent: every request goes to the fake. */
export const OSS_FAKE_DERIVATIVE_HOST = 'synthetic-cdn.derivative.autodesk.com';
export const OSS_FAKE_STORAGE_HOST = 'synthetic-oss.s3.eu-west-1.amazonaws.com';
const COOKIE_NAMES = ['CloudFront-Policy', 'CloudFront-Key-Pair-Id', 'CloudFront-Signature'];
const AEC_URN_END = '/output/Resource/AECModelData.json';

export interface OssFakeCall {
  method: string;
  /** Without the query. */
  url: string;
  host: string;
  path: string;
  search: string;
  headers: Record<string, string>;
  body?: string;
  redirect?: string;
}

interface StoredObject {
  bytes: Buffer;
  sha1: string;
  lastModifiedMs: number;
}

/** What a manifest answer is after a job: converted at once, still working, or failed. */
export type OssFakeJobEnd = 'success' | 'inprogress' | 'failed';

export interface OssFakeJob {
  /** The object id the job was for (decoded from its urn). */
  objectId: string;
  force: boolean;
  region?: string;
  scopes: string[];
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
const notFound = (): Response => json({ reason: 'Synthetic: not found.' }, 404);

/** The object id of a key, as OSS names it. */
export const ossFakeObjectId = (bucket: string, key: string): string =>
  `urn:adsk.objects:os.object:${bucket}/${key}`;

export class OssShapedBuckets {
  readonly calls: OssFakeCall[] = [];
  readonly jobs: OssFakeJob[] = [];
  /** The manifest each object id answers. No entry: 404 (never converted). */
  readonly manifests = new Map<string, unknown>();
  /** What a job leaves the manifest as. */
  jobEnd: OssFakeJobEnd | ((objectId: string) => OssFakeJobEnd) = 'success';
  /** Objects per page of a list (Autodesk: at most 100). */
  pageLimitCap = 100;
  private readonly buckets = new Map<string, Map<string, StoredObject>>();
  private readonly tokenScopes = new Map<string, { grant: string; scopes: string[] }>();
  private readonly once: { match: (call: OssFakeCall) => boolean; answer: () => Response }[] = [];
  private tokens = 0;
  private clock: number;

  constructor(options: { buckets?: readonly string[]; now?: number } = {}) {
    for (const bucket of options.buckets ?? []) this.buckets.set(bucket, new Map());
    this.clock = options.now ?? Date.UTC(2026, 11, 1);
  }

  /** Uploads (or writes again) an object. A new content is a new sha1 and a later change time. */
  put(bucket: string, key: string, content: string, lastModifiedMs?: number): string {
    const objects = this.buckets.get(bucket) ?? new Map<string, StoredObject>();
    this.buckets.set(bucket, objects);
    this.clock += 60_000;
    const bytes = Buffer.from(content, 'utf8');
    objects.set(key, {
      bytes,
      sha1: createHash('sha1').update(bytes).digest('hex'),
      lastModifiedMs: lastModifiedMs ?? this.clock,
    });
    return ossFakeObjectId(bucket, key);
  }

  /** Deletes an object, as an uploader would (Nexus never does). */
  remove(bucket: string, key: string): void {
    this.buckets.get(bucket)?.delete(key);
  }

  sha1Of(bucket: string, key: string): string {
    const object = this.buckets.get(bucket)?.get(key);
    if (!object) throw new Error(`no object ${bucket}/${key}`);
    return object.sha1;
  }

  /** The manifest of a finished conversion (svf2, with the level data), as the viewer fixture has it. */
  converted(objectId: string): void {
    this.manifests.set(objectId, AUTODESK_SHAPED_MANIFEST);
  }

  /** The next request this matches gets this answer instead, once. */
  respondOnce(match: (call: OssFakeCall) => boolean, answer: () => Response): void {
    this.once.push({ match, answer });
  }

  apiCalls(): OssFakeCall[] {
    return this.calls.filter((c) => c.url !== OSS_FAKE_TOKEN_URL);
  }

  /** The grant and scopes of each token request, in order. */
  tokenRequests(): { grant: string; scopes: string[] }[] {
    return this.calls
      .filter((c) => c.url === OSS_FAKE_TOKEN_URL)
      .map((c) => {
        const form = new URLSearchParams(c.body ?? '');
        return {
          grant: form.get('grant_type') ?? '',
          scopes: (form.get('scope') ?? '').split(' '),
        };
      });
  }

  readonly fetch: typeof fetch = ((input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const call: OssFakeCall = {
      method: init.method ?? 'GET',
      url: url.href.split('?')[0] ?? url.href,
      host: url.host,
      path: url.pathname,
      search: url.search,
      headers,
      ...(typeof init.body === 'string' ? { body: init.body } : {}),
      ...(init.redirect !== undefined ? { redirect: init.redirect } : {}),
    };
    if (init.signal?.aborted) {
      return Promise.reject(
        init.signal.reason instanceof Error ? init.signal.reason : new Error('aborted'),
      );
    }
    this.calls.push(call);
    const index = this.once.findIndex((entry) => entry.match(call));
    const answer = index >= 0 ? this.once.splice(index, 1)[0]!.answer() : this.route(call, url);
    return Promise.resolve(answer);
  }) as typeof fetch;

  private route(call: OssFakeCall, url: URL): Response {
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (url.host === OSS_FAKE_DERIVATIVE_HOST) {
      const cookie = call.headers.cookie ?? '';
      if (!COOKIE_NAMES.every((name) => cookie.includes(`${name}=`))) {
        return new Response('missing cookies', { status: 403 });
      }
      return (parts[1] ?? '').endsWith(AEC_URN_END)
        ? json(AUTODESK_SHAPED_AEC_MODEL_DATA)
        : notFound();
    }
    if (url.host === OSS_FAKE_STORAGE_HOST) {
      const [bucket, ...key] = parts.slice(1);
      const object = this.buckets.get(bucket ?? '')?.get(key.join('/'));
      return object ? new Response(new Uint8Array(object.bytes), { status: 200 }) : notFound();
    }
    if (url.origin !== OSS_FAKE_API_ORIGIN) return new Response('unknown host', { status: 502 });

    if (call.url === OSS_FAKE_TOKEN_URL && call.method === 'POST') {
      const form = new URLSearchParams(call.body ?? '');
      this.tokens += 1;
      const token = `synthetic-oss-token-${this.tokens}`;
      this.tokenScopes.set(token, {
        grant: form.get('grant_type') ?? '',
        scopes: (form.get('scope') ?? '').split(' '),
      });
      return json({ access_token: token, token_type: 'Bearer', expires_in: 3599 });
    }
    const token = this.tokenScopes.get((call.headers.authorization ?? '').replace(/^Bearer /, ''));
    if (!token) return json({ reason: 'Synthetic: no token.' }, 401);
    const twoLegged = token.grant === 'client_credentials';

    // POST modelderivative/v2/designdata/job
    if (call.url === OSS_FAKE_JOB_URL) {
      if (call.method !== 'POST') return json({}, 405);
      if (!token.scopes.includes('data:write') || !token.scopes.includes('data:read')) {
        return json({ reason: 'Synthetic: the token lacks a scope.' }, 403);
      }
      let body: { input?: { urn?: string } };
      try {
        body = JSON.parse(call.body ?? '') as { input?: { urn?: string } };
      } catch {
        return json({ reason: 'Synthetic: not JSON.' }, 400);
      }
      const objectId = Buffer.from(body.input?.urn ?? '', 'base64url').toString('utf8');
      const force = call.headers['x-ads-force'] === 'true';
      this.jobs.push({
        objectId,
        force,
        ...(call.headers.region !== undefined ? { region: call.headers.region } : {}),
        scopes: token.scopes,
      });
      if (!force && this.manifests.get(objectId) === AUTODESK_SHAPED_MANIFEST) {
        return json({ result: 'created', urn: body.input?.urn }, 201);
      }
      const end = typeof this.jobEnd === 'function' ? this.jobEnd(objectId) : this.jobEnd;
      this.manifests.set(
        objectId,
        end === 'success'
          ? AUTODESK_SHAPED_MANIFEST
          : end === 'failed'
            ? AUTODESK_SHAPED_MANIFEST_FAILED
            : AUTODESK_SHAPED_MANIFEST_IN_PROGRESS,
      );
      return json({ result: 'success', urn: body.input?.urn, acceptedJobs: { output: {} } });
    }
    if (call.method !== 'GET') return json({}, 405);

    // oss/v2/buckets/:bucket/objects[/:key/(details|signeds3download)]
    if (parts[0] === 'oss' && parts[2] === 'buckets') {
      if (!twoLegged) return json({ reason: 'Synthetic: app only.' }, 403);
      const objects = this.buckets.get(parts[3] ?? '');
      if (!objects) return notFound();
      if (parts.length === 5 && parts[4] === 'objects') {
        const limit = Math.min(this.pageLimitCap, Number(url.searchParams.get('limit') ?? '10'));
        const begins = url.searchParams.get('beginsWith') ?? '';
        const startAt = url.searchParams.get('startAt');
        const keys = [...objects.keys()]
          .filter((key) => key.startsWith(begins))
          .sort()
          .filter((key) => startAt === null || key > startAt);
        const page = keys.slice(0, limit);
        return json({
          items: page.map((key) => ({
            bucketKey: parts[3],
            objectKey: key,
            objectId: ossFakeObjectId(parts[3]!, key),
            sha1: objects.get(key)!.sha1,
            size: objects.get(key)!.bytes.length,
            location: `${OSS_FAKE_API_ORIGIN}/oss/v2/buckets/${parts[3]}/objects/${encodeURIComponent(key)}`,
          })),
          ...(keys.length > page.length
            ? {
                next: `${OSS_FAKE_API_ORIGIN}/oss/v2/buckets/${parts[3]}/objects?startAt=${encodeURIComponent(page.at(-1)!)}&limit=${limit}`,
              }
            : {}),
        });
      }
      const object = objects.get(parts[5] ?? '');
      if (parts[4] !== 'objects' || !object) return notFound();
      if (parts[6] === 'details') {
        return json({
          bucketKey: parts[3],
          objectKey: parts[5],
          objectId: ossFakeObjectId(parts[3]!, parts[5]!),
          sha1: object.sha1,
          size: object.bytes.length,
          contentType: 'application/octet-stream',
          ...(url.searchParams.get('with')?.includes('lastModifiedDate')
            ? { lastModifiedDate: object.lastModifiedMs }
            : {}),
        });
      }
      if (parts[6] === 'signeds3download') {
        return json({
          status: 'complete',
          url: `https://${OSS_FAKE_STORAGE_HOST}/signed/${parts[3]}/${parts[5]}?X-Amz-Signature=SYNTHETIC`,
          size: object.bytes.length,
          sha1: object.sha1,
        });
      }
      return notFound();
    }
    // modelderivative/v2/designdata/:urn/manifest[/:derivativeUrn/signedcookies]
    if (parts[0] === 'modelderivative' && parts[2] === 'designdata' && parts[4] === 'manifest') {
      const objectId = Buffer.from(parts[3] ?? '', 'base64url').toString('utf8');
      const manifest = this.manifests.get(objectId);
      if (manifest === undefined) return notFound();
      if (parts.length === 5) return json(manifest);
      if (parts[6] === 'signedcookies' && (parts[5] ?? '').endsWith(AEC_URN_END)) {
        const headers = new Headers({ 'content-type': 'application/json' });
        for (const name of COOKIE_NAMES) {
          headers.append('set-cookie', `${name}=synthetic-${name}; Path=/; Secure; HttpOnly`);
        }
        return new Response(
          JSON.stringify({
            size: Buffer.byteLength(JSON.stringify(AUTODESK_SHAPED_AEC_MODEL_DATA)),
            url: `https://${OSS_FAKE_DERIVATIVE_HOST}/derivative/${encodeURIComponent(parts[5] ?? '')}`,
          }),
          { status: 200, headers },
        );
      }
    }
    return notFound();
  }
}
