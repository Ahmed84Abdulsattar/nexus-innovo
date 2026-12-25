import { createHash, generateKeyPairSync, type KeyObject } from 'node:crypto';
import {
  AUTODESK_SHAPED_FIXTURE,
  type AutodeskShapedFixture,
} from '@nexus/connectors-core/testing';
import { AutodeskFormaConnector, type AutodeskFormaConnectorOptions } from '../src/connector.js';
import { AUTODESK_API_ORIGIN, AUTODESK_TOKEN_URL } from '../src/endpoints.js';
import { AutodeskSignInClient, type AutodeskSignInClientOptions } from '../src/sign-in.js';

/**
 * A fake Autodesk for tests: a `fetch` that answers from synthetic fixtures. No network. It records every request,
 * so a test can say which calls were made, with which method and which headers.
 */

export interface RecordedCall {
  method: string;
  url: string;
  host: string;
  path: string;
  /** The query, as sent. */
  search: string;
  headers: Record<string, string>;
  body?: string;
  /** The `redirect` option of the request, as given. */
  redirect?: string;
}

// Hosts of the shape the allow-list takes (`SIGNED_HOST_SUFFIXES`). Nothing is ever sent: every request of a test
// goes to the fake below.
export const STORAGE_HOST = 'synthetic-bucket.s3.eu-west-1.amazonaws.com';
export const DERIVATIVE_HOST = 'cdn.derivative.autodesk.com';
/** Made up, and marked so a test can look for it in logs and errors. */
export const SIGNED_QUERY = 'X-Amz-Signature=SYNTHETIC-SIGNATURE-DO-NOT-LOG';
export const COOKIE_NAMES = ['CloudFront-Policy', 'CloudFront-Key-Pair-Id', 'CloudFront-Signature'];

export interface FakeAutodeskOptions {
  fixture?: AutodeskShapedFixture;
  /** Manifest answers, keyed by the version id (not encoded). No entry: 404. */
  manifests?: Record<string, unknown>;
  /** The level data file, keyed by the derivative urn. */
  levelData?: Record<string, unknown>;
  /** Other derivative files (the `.svf` pack), as bytes, keyed by the derivative urn. */
  derivativeFiles?: Record<string, Buffer>;
  /** Seconds a token lives. Default 3599. */
  tokenLifeSeconds?: number;
}

export interface FakeAutodesk {
  fetch: typeof fetch;
  calls: RecordedCall[];
  /** The next request this matches gets this answer instead, once. */
  respondOnce(match: (call: RecordedCall) => boolean, answer: () => Response): void;
  /** Requests to Autodesk's API host that are not the token exchange. */
  apiCalls(): RecordedCall[];
  tokenCalls(): RecordedCall[];
}

const json = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
  });
const notFound = (): Response =>
  json({ developerMessage: 'The requested resource does not exist.' }, { status: 404 });

export function fakeAutodesk(options: FakeAutodeskOptions = {}): FakeAutodesk {
  const fixture = options.fixture ?? AUTODESK_SHAPED_FIXTURE;
  const calls: RecordedCall[] = [];
  const once: { match: (call: RecordedCall) => boolean; answer: () => Response }[] = [];
  /** object key -> the version it was last asked for (the fixture reuses object keys). */
  const objectVersions = new Map<string, string>();
  let tokens = 0;

  const versionRow = (versionId: string) =>
    Object.values(fixture.versionsByItem)
      .flatMap((doc) => doc.data)
      .find((row) => row.id === versionId);

  const route = (call: RecordedCall, url: URL): Response => {
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const page = Number(url.searchParams.get('page[number]') ?? '0');

    if (url.host === STORAGE_HOST) {
      const bytes = fixture.bytesByVersion[parts[1] ?? ''];
      return bytes === undefined ? notFound() : new Response(bytes, { status: 200 });
    }
    if (url.host === DERIVATIVE_HOST) {
      const cookie = call.headers.cookie ?? '';
      if (!COOKIE_NAMES.every((name) => cookie.includes(`${name}=`))) {
        return new Response('missing cookies', { status: 403 });
      }
      const file = options.derivativeFiles?.[parts[1] ?? ''];
      if (file !== undefined) return new Response(new Uint8Array(file), { status: 200 });
      const data = options.levelData?.[parts[1] ?? ''];
      return data === undefined ? notFound() : json(data);
    }
    if (url.origin !== AUTODESK_API_ORIGIN) return new Response('unknown host', { status: 502 });

    if (call.url === AUTODESK_TOKEN_URL && call.method === 'POST') {
      tokens += 1;
      return json({
        access_token: `synthetic-token-${tokens}`,
        token_type: 'Bearer',
        expires_in: options.tokenLifeSeconds ?? 3599,
      });
    }
    if (call.method !== 'GET') return json({}, { status: 405 });
    if (!/^Bearer synthetic-token-\d+$/.test(call.headers.authorization ?? '')) {
      return json({ developerMessage: 'no token' }, { status: 401 });
    }

    // project/v1/hubs[/:hub/projects[/:project/topFolders]]
    if (parts[0] === 'project' && parts[2] === 'hubs') {
      if (parts.length === 3) return json(fixture.hubs);
      if (parts[4] === 'projects' && parts.length === 5) {
        const pages = fixture.projectsByHub[parts[3] ?? ''];
        if (!pages) return notFound();
        return json(pages[page] ?? { jsonapi: { version: '1.0' }, data: [] });
      }
      if (parts[6] === 'topFolders') {
        const top = fixture.topFoldersByProject[parts[5] ?? ''];
        return top ? json(top) : notFound();
      }
    }
    // data/v1/projects/:project/...
    if (parts[0] === 'data' && parts[2] === 'projects') {
      if (parts[4] === 'folders' && parts[6] === 'contents') {
        const pages = fixture.contentsByFolder[parts[5] ?? ''];
        if (!pages) return notFound();
        const doc = pages[page] ?? { jsonapi: { version: '1.0' }, data: [] };
        // "The tip version for each item resource is included by default."
        const included = doc.data
          .map((row) => versionRow(row.relationships?.tip?.data?.id ?? ''))
          .filter((row) => row !== undefined);
        return json({ ...doc, included });
      }
      if (parts[4] === 'items' && parts[6] === 'versions') {
        const doc = fixture.versionsByItem[parts[5] ?? ''];
        if (!doc) return notFound();
        return json(page === 0 ? doc : { jsonapi: { version: '1.0' }, data: [] });
      }
      if (parts[4] === 'versions' && parts.length === 6) {
        const row = versionRow(parts[5] ?? '');
        if (!row) return notFound();
        const storage = row.relationships?.storage?.data?.id ?? '';
        objectVersions.set(storage.slice(storage.indexOf('/') + 1), row.id);
        return json({ jsonapi: { version: '1.0' }, data: row });
      }
    }
    // oss/v2/buckets/:bucket/objects/:object/signeds3download
    if (parts[0] === 'oss' && parts[6] === 'signeds3download') {
      const versionId = objectVersions.get(parts[5] ?? '');
      const bytes = versionId === undefined ? undefined : fixture.bytesByVersion[versionId];
      if (versionId === undefined || bytes === undefined) return notFound();
      return json({
        status: 'complete',
        url: `https://${STORAGE_HOST}/signed/${encodeURIComponent(versionId)}?${SIGNED_QUERY}`,
        params: { 'content-type': 'application/octet-stream' },
        size: Buffer.byteLength(bytes),
        sha1: createHash('sha1').update(bytes).digest('hex'),
      });
    }
    // modelderivative/v2/designdata/:urn/manifest[/:derivativeUrn/signedcookies]
    if (parts[0] === 'modelderivative' && parts[2] === 'designdata' && parts[4] === 'manifest') {
      const versionId = Buffer.from(parts[3] ?? '', 'base64url').toString('utf8');
      const manifest = options.manifests?.[versionId];
      if (manifest === undefined) return notFound();
      if (parts.length === 5) return json(manifest);
      if (parts[6] === 'signedcookies') {
        const file = options.derivativeFiles?.[parts[5] ?? ''];
        const data = options.levelData?.[parts[5] ?? ''];
        if (data === undefined && file === undefined) return notFound();
        const headers = new Headers({ 'content-type': 'application/json' });
        for (const name of COOKIE_NAMES) {
          headers.append('set-cookie', `${name}=synthetic-${name}; Path=/; Secure; HttpOnly`);
        }
        return new Response(
          JSON.stringify({
            etag: 'synthetic',
            size: file?.byteLength ?? Buffer.byteLength(JSON.stringify(data)),
            url: `https://${DERIVATIVE_HOST}/derivative/${encodeURIComponent(parts[5] ?? '')}`,
            'content-type': 'application/json',
            expiration: 1_800_000_000_000,
          }),
          { status: 200, headers },
        );
      }
    }
    return notFound();
  };

  const fakeFetch = ((input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const call: RecordedCall = {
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
    calls.push(call);
    const index = once.findIndex((entry) => entry.match(call));
    const answer = index >= 0 ? once.splice(index, 1)[0]!.answer() : route(call, url);
    // As `fetch` does: with `redirect: 'error'` a redirect is a network error, and the next host is never asked.
    if (answer.status >= 300 && answer.status < 400 && call.redirect === 'error') {
      return Promise.reject(new TypeError('fetch failed'));
    }
    return Promise.resolve(answer);
  }) as typeof fetch;

  return {
    fetch: fakeFetch,
    calls,
    respondOnce: (match, answer) => once.push({ match, answer }),
    apiCalls: () =>
      calls.filter(
        (c) => c.host === new URL(AUTODESK_API_ORIGIN).host && c.url !== AUTODESK_TOKEN_URL,
      ),
    tokenCalls: () => calls.filter((c) => c.url === AUTODESK_TOKEN_URL),
  };
}

/** A throwaway key pair, made when the tests run. No key is stored in the repository. */
let keyPair: { privateKey: KeyObject; publicKey: KeyObject; pem: string } | undefined;
export function syntheticKeyPair(): { privateKey: KeyObject; publicKey: KeyObject; pem: string } {
  if (!keyPair) {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    keyPair = {
      ...pair,
      pem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    };
  }
  return keyPair;
}

/** Marked values, so a test can look for them in errors, logs and JSON. */
export const SYNTHETIC_SECRET = 'SYNTHETIC-CLIENT-SECRET-DO-NOT-LOG';
export const syntheticAccount = () => ({
  clientId: 'synthetic-client-id',
  clientSecret: SYNTHETIC_SECRET,
  serviceAccountId: 'SYNTHETICSERVICEACCOUNT',
  keyId: 'synthetic-key-id',
  privateKey: syntheticKeyPair().pem,
});

export function makeSignIn(
  fake: FakeAutodesk,
  options: Partial<AutodeskSignInClientOptions> = {},
): AutodeskSignInClient {
  return new AutodeskSignInClient({
    serviceAccount: syntheticAccount(),
    fetch: fake.fetch,
    budgetShare: 1,
    ...options,
  });
}

export function makeConnector(
  fake: FakeAutodesk,
  options: Partial<AutodeskFormaConnectorOptions> = {},
): AutodeskFormaConnector {
  return new AutodeskFormaConnector({
    signIn: options.signIn ?? makeSignIn(fake, options.now ? { now: options.now } : {}),
    fetch: fake.fetch,
    budgetShare: 1,
    sleep: () => Promise.resolve(),
    ...options,
  });
}
