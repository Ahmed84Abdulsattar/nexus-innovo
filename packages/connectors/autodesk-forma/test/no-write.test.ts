import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  AUTODESK_SHAPED_IDS as IDS,
  MODEL_SOURCE_METHODS,
  OssShapedBuckets,
  drain,
  writeLikeMethods,
} from '@nexus/connectors-core/testing';
import { describe, expect, it } from 'vitest';
import { AUTODESK_TOKEN_URL, autodeskUrls } from '../src/endpoints.js';
import { AutodeskOssConnector } from '../src/oss/connector.js';
import { TRANSLATE_JOB_SCOPES } from '../src/oss/translate-job.js';
import { AutodeskSignInClient } from '../src/sign-in.js';
import { fakeAutodesk, makeConnector, syntheticAccount } from './fake-autodesk.js';
import {
  SYNTHETIC_LEVEL_DATA,
  SYNTHETIC_MANIFEST_BOTH,
  SYNTHETIC_SVF_METADATA,
  SYNTHETIC_SVF_URN,
} from './fixtures.js';
import { makeZip } from './zip-builder.js';

/**
 * P2-29, ADR 0025 decision 2: NO CALL OF THIS PACKAGE CAN WRITE TO AUTODESK OR START A CONVERSION THERE, with ONE
 * exception since P2-OSS (ADR 0027): the order of a conversion of a Forge bucket file, in `src/oss/translate-job.ts`
 * and nowhere else. That file is the only one that may name the job address, `data:write` and `x-ads-force`, and the
 * only caller of the transport's one POST (`postJson`). No object of a bucket is ever written, moved or deleted.
 *
 * Three guards:
 * 1. a scan of the package's source: the only HTTP methods are GET and the one POST of the token exchange, and no
 *    address or scope that writes or starts a job is named anywhere, not even in a comment;
 * 2. every address the package can build is on a list of known read addresses;
 * 3. every method of the connector is run against a fake Autodesk, and what was sent is checked.
 *
 * A new file, a new address or a new method is covered the day it is added.
 */

const TRANSLATE_FILE = 'oss/translate-job.ts';
const src = fileURLToPath(new URL('../src/', import.meta.url));
const sources = (readdirSync(src, { recursive: true }) as string[])
  .filter((name) => name.endsWith('.ts'))
  .map((name) => ({ name: name.replaceAll('\\', '/'), text: readFileSync(src + name, 'utf8') }));

/** Addresses, scopes and words that write to Autodesk or start work there. */
const FORBIDDEN: [what: string, pattern: RegExp][] = [
  ['a Model Derivative job address', /designdata\/job|\/job\b|\/jobs\b/i],
  ['a Model Derivative references address', /\/references\b/i],
  ['a Model Derivative properties query or object tree', /:query|:fetch|\/metadata\b/i],
  ['a Data Management write address', /\/commands\b|\/storage\b|\/downloads\b|\/relationships\//i],
  ['an upload address', /signeds3upload|batchsigneds3|\/resumable\b/i],
  ['a bucket address that writes', /\/buckets['"`]|\/copyto\//i],
  ['a webhook address', /webhooks/i],
  ['a Model Properties index or diff (a job)', /\/indexes|\/diffs|index\/v2/i],
  ['GraphQL', /graphql/i],
  [
    'a write scope',
    /data:(write|create|search)|bucket:(create|update|delete)|code:all|account:write|viewables:write/i,
  ],
  ['an HTTP method that writes', /['"`](PUT|PATCH|DELETE)['"`]/],
  ['a job option', /generateMasterViews|x-ads-force|x-ads-derivative-format/i],
];

/**
 * Every place a source names an HTTP method, however it is written: `method: 'GET'`, a quoted or computed key,
 * the shorthand `{ method }`, a spread-in `method,` on its own line, and an assignment `x.method = …`. A way that
 * is not a plain `method: '<literal>'` shows up in the list as it is written, and the list below then fails.
 */
function methodsOf(files: { name: string; text: string }[]): string[] {
  const found: string[] = [];
  for (const { name, text } of files) {
    // Comments are not code: a sentence about "the method" is not a request.
    const code = text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
    for (const m of code.matchAll(/['"`[]*\bmethod\b['"`\]]*\s*([:=])\s*([^,\n;]+)/g)) {
      found.push(`${name}: ${m[2]!.trim()}`);
    }
    // The shorthand property and a bare variable or parameter of that name.
    for (const m of code.matchAll(/[{,(]\s*\bmethod\b\s*(?=[,})])/g)) {
      found.push(`${name}: shorthand ${m[0].trim().replace(/\s+/g, ' ')}`);
    }
    for (const m of code.matchAll(/\b(const|let|var)\s+method\b/g)) {
      found.push(`${name}: variable ${m[0]}`);
    }
  }
  return found;
}

describe('the source of the package', () => {
  it('the method scan catches every way of writing one', () => {
    const one = (text: string): string[] => methodsOf([{ name: 'x.ts', text }]);
    expect(one("fetch(url, { method: 'GET' })")).toEqual(["x.ts: 'GET' })"]);
    expect(one("fetch(url, { 'method': verb })")).toEqual(['x.ts: verb })']);
    expect(one('fetch(url, { ["method"]: verb })')).toEqual(['x.ts: verb })']);
    expect(one('fetch(url, { method })')).toEqual(['x.ts: shorthand { method']);
    expect(one('fetch(url, { headers, method })')).toEqual(['x.ts: shorthand , method']);
    expect(one('fetch(url, {\n  headers,\n  method,\n})')).toEqual(['x.ts: shorthand , method']);
    expect(one("const method = 'PO' + 'ST';")).toEqual([
      "x.ts: 'PO' + 'ST'",
      'x.ts: variable const method',
    ]);
    expect(one("init.method = 'POST';")).toEqual(["x.ts: 'POST'"]);
    expect(one('// the method: a sentence\n/* method: PUT */\nconst a = 1;')).toEqual([]);
  });

  it('has source files to scan', () => {
    expect(sources.map((s) => s.name).sort()).toEqual([
      'body.ts',
      'connector.ts',
      'endpoints.ts',
      'errors.ts',
      'factory.ts',
      'http.ts',
      'index.ts',
      'mapping.ts',
      'oss/connector.ts',
      'oss/factory.ts',
      'oss/keys.ts',
      'oss/translate-job.ts',
      'shape-reader.ts',
      'shape-transform.ts',
      'sign-in.ts',
      'zip.ts',
    ]);
  });

  it('names no address, scope or method that writes or starts a job, but in the one translate file', () => {
    const found: string[] = [];
    for (const { name, text } of sources) {
      for (const [what, pattern] of FORBIDDEN) {
        const match = pattern.exec(text);
        if (match) found.push(`${name}: ${what}`);
      }
    }
    expect(found.sort()).toEqual(
      [
        `${TRANSLATE_FILE}: a Model Derivative job address`,
        `${TRANSLATE_FILE}: a write scope`,
        `${TRANSLATE_FILE}: a job option`,
      ].sort(),
    );
    // And there, the write scope is `data:write` only, the job option the one header, the address the one job.
    const translate = sources.find((s) => s.name === TRANSLATE_FILE)!.text;
    expect([...translate.matchAll(/data:(write|create|search)/gi)].map((m) => m[0])).toEqual(
      expect.arrayContaining(['data:write']),
    );
    expect(translate).not.toMatch(
      /data:(create|search)|bucket:|generateMasterViews|x-ads-derivative-format/i,
    );
    expect([...translate.matchAll(/https?:\/\/[^\s'"`]+/g)].map((m) => m[0])).toEqual([
      'https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/jobs/job-POST/',
    ]);
    expect(translate).toMatch(
      /TRANSLATE_JOB_URL = `\$\{AUTODESK_API_ORIGIN\}\/modelderivative\/v2\/designdata\/job`;/,
    );
  });

  it("the transport's one POST is called from the translate file only, to the job address only", () => {
    const callers = sources.filter(({ text }) => /\.postJson\b/.test(text)).map((s) => s.name);
    expect(callers).toEqual([TRANSLATE_FILE]);
    const translate = sources.find((s) => s.name === TRANSLATE_FILE)!.text;
    expect([...translate.matchAll(/\.postJson\(/g)]).toHaveLength(1);
    expect(translate).toMatch(/\.postJson\(\s*\{\s*url: TRANSLATE_JOB_URL,/);
    // The bucket connector builds the translator, but never calls it: only the worker's translate step does.
    const oss = sources.find((s) => s.name === 'oss/connector.ts')!.text;
    expect(oss).not.toMatch(/startTranslation\(/);
  });

  it("sends GET everywhere, and POST twice: the token exchange and the transport's one POST", () => {
    expect(methodsOf(sources).sort()).toEqual([
      "http.ts: 'GET'",
      "http.ts: 'POST'",
      "sign-in.ts: 'POST'",
    ]);
    // The POST goes to the token address, a constant, and nowhere else.
    const signIn = sources.find((s) => s.name === 'sign-in.ts')!.text;
    expect(signIn).toMatch(/this\.#fetch\(AUTODESK_TOKEN_URL,\s*\{[^}]*method: 'POST'/s);
    expect(AUTODESK_TOKEN_URL).toBe('https://developer.api.autodesk.com/authentication/v2/token');
  });

  it('makes requests in two places only: the GET transport and the sign-in client', () => {
    const callers = sources
      .filter(({ text }) =>
        /\bfetch\w*\s*\(|\.#fetch\(|\.request\(|XMLHttpRequest|node:https?|undici/.test(text),
      )
      .map((s) => s.name);
    expect(callers.sort()).toEqual(['http.ts', 'sign-in.ts']);
  });

  it('depends on no Autodesk SDK and on no HTTP client: nothing brings a write call with it', () => {
    const pkg = JSON.parse(readFileSync(src + '../package.json', 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(['@nexus/connectors-core']);
    const imports = sources.flatMap(({ text }) =>
      [...text.matchAll(/from '([^'.][^']*)'/g)].map((m) => m[1]!),
    );
    expect([...new Set(imports)].sort()).toEqual([
      '@nexus/connectors-core',
      'node:crypto',
      'node:stream',
      'node:stream/web',
      'node:util',
      'node:zlib',
    ]);
    // No `import()` and no `require()`: nothing is loaded by a name the scan above cannot see.
    expect(sources.filter(({ text }) => /\bimport\s*\(|\brequire\s*\(/.test(text))).toEqual([]);
  });
});

describe('every address the package can build is a known read address', () => {
  const READ_ADDRESSES = [
    /^https:\/\/developer\.api\.autodesk\.com\/project\/v1\/hubs$/,
    /^https:\/\/developer\.api\.autodesk\.com\/project\/v1\/hubs\/[^/]+\/projects\?page%5Bnumber%5D=\d+&page%5Blimit%5D=\d+$/,
    /^https:\/\/developer\.api\.autodesk\.com\/project\/v1\/hubs\/[^/]+\/projects\/[^/]+\/topFolders\?projectFilesOnly=true$/,
    /^https:\/\/developer\.api\.autodesk\.com\/data\/v1\/projects\/[^/]+\/folders\/[^/]+\/contents\?page%5Bnumber%5D=\d+&page%5Blimit%5D=\d+$/,
    /^https:\/\/developer\.api\.autodesk\.com\/data\/v1\/projects\/[^/]+\/items\/[^/]+\/versions\?page%5Bnumber%5D=\d+&page%5Blimit%5D=\d+$/,
    /^https:\/\/developer\.api\.autodesk\.com\/data\/v1\/projects\/[^/]+\/versions\/[^/]+$/,
    /^https:\/\/developer\.api\.autodesk\.com\/oss\/v2\/buckets\/[^/]+\/objects\/[^/]+\/signeds3download$/,
    /^https:\/\/developer\.api\.autodesk\.com\/modelderivative\/v2\/designdata\/[^/]+\/manifest$/,
    /^https:\/\/developer\.api\.autodesk\.com\/modelderivative\/v2\/designdata\/[^/]+\/manifest\/[^/]+\/signedcookies$/,
    // A page of a bucket's list (the bucket source of P2-OSS and `pnpm keys:check`), and one object's details.
    /^https:\/\/developer\.api\.autodesk\.com\/oss\/v2\/buckets\/[^/]+\/objects\?limit=\d+(&beginsWith=[^&#/]+)?(&startAt=[^&#/]+)?$/,
    /^https:\/\/developer\.api\.autodesk\.com\/oss\/v2\/buckets\/[^/]+\/objects\/[^/]+\/details\?with=lastModifiedDate$/,
  ];

  it('each builder gives one of them, also for an id that tries to leave its place', () => {
    const hostile = 'x/job?x=1#/y';
    const built: Record<keyof typeof autodeskUrls, string> = {
      hubs: autodeskUrls.hubs(),
      hubProjects: autodeskUrls.hubProjects(hostile, 0, 200),
      topFolders: autodeskUrls.topFolders(hostile, hostile),
      folderContents: autodeskUrls.folderContents(hostile, hostile, 3, 200),
      itemVersions: autodeskUrls.itemVersions(hostile, hostile, 0, 200),
      version: autodeskUrls.version(hostile, hostile),
      storedFileAddress: autodeskUrls.storedFileAddress(hostile, hostile),
      manifest: autodeskUrls.manifest(hostile),
      derivativeAddress: autodeskUrls.derivativeAddress(hostile, hostile),
      bucketObjects: autodeskUrls.bucketObjects(hostile, 100, {
        beginsWith: hostile,
        startAt: hostile,
      }),
      objectDetails: autodeskUrls.objectDetails(hostile, hostile),
    };
    // The page limit is clamped to what the page allows, and the plain form (the key check's) is a read address too.
    expect(autodeskUrls.bucketObjects('b-1', 1000)).toMatch(/\?limit=100$/);
    expect(autodeskUrls.bucketObjects('b-1', 0)).toMatch(/\?limit=1$/);
    // A builder that is added without a line here fails the type of `built`; one with no read address fails below.
    expect(Object.keys(built).sort()).toEqual(Object.keys(autodeskUrls).sort());
    for (const [name, url] of Object.entries(built)) {
      expect(
        READ_ADDRESSES.some((pattern) => pattern.test(url)),
        `${name}: ${url}`,
      ).toBe(true);
      // The id stays one path segment: it cannot become `/job`.
      expect(new URL(url).pathname, name).not.toMatch(/\/job\b/);
    }
    // A dot segment, or no id at all, is refused before an address exists.
    for (const bad of ['', '..', '../../job', 'a/./b']) {
      expect(() => autodeskUrls.manifest(bad), bad).toThrow(RangeError);
      expect(() => autodeskUrls.version('p', bad), bad).toThrow(RangeError);
    }
  });
});

describe('what the connector really sends', () => {
  const project = { externalId: IDS.project1, hubExternalId: IDS.hub, region: 'EMEA' };
  const version = { externalId: IDS.rvtVersion3, project };
  const LEVEL_DATA_URN = 'urn:adsk.viewing:fs.file:c3ludGhldGlj/output/Resource/AECModelData.json';

  it('has only read methods', () => {
    const connector = makeConnector(fakeAutodesk());
    expect(writeLikeMethods(connector)).toEqual([]);
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(connector)).filter(
      (name) => name !== 'constructor',
    );
    // Every method, the private helpers included. A new one must be added here, by someone who read this file.
    expect(methods.sort()).toEqual(
      [
        ...MODEL_SOURCE_METHODS,
        'readManifest',
        'readVersionDetail',
        'readLevelData',
        'readGeoreference',
        'readOutline',
        'readRooms',
        'readDerivativeFile',
        'nothingOf',
        'call',
        // P2-OSS: the stored-file read of `downloadVersion`, shared with the bucket connector (both GETs).
        'downloadStoredObject',
        'streamStoredFile',
        // Sends nothing: it changes how long a later read may wait for room in the request budget (P2-28).
        'setMaxBudgetWaitMs',
        'viewableRef',
      ].sort(),
    );
  });

  it('runs every method and sends only GETs, plus the token exchange with data:read', async () => {
    const fake = fakeAutodesk({
      // Both conversions listed: the outline read then really fetches the `.svf` pack.
      manifests: { [IDS.rvtVersion3]: SYNTHETIC_MANIFEST_BOTH },
      levelData: { [LEVEL_DATA_URN]: SYNTHETIC_LEVEL_DATA },
      derivativeFiles: {
        [SYNTHETIC_SVF_URN]: makeZip([
          { name: 'metadata.json', data: JSON.stringify(SYNTHETIC_SVF_METADATA) },
        ]),
      },
    });
    const connector = makeConnector(fake);
    await connector.health();
    await drain(connector.listProjects());
    await drain(connector.walkFolders(project));
    await drain(
      connector.walkFolders(project, {
        folderExternalId: IDS.modelsFolder,
        path: 'Project Files/Models',
      }),
    );
    await connector.listVersions({ externalId: IDS.rvtItem, project });
    await drain(
      (await connector.downloadVersion(
        { externalId: IDS.pdfVersion2, project },
        { maxBytes: 1000 },
      )) as AsyncIterable<unknown>,
    );
    await connector.readManifest(version);
    await connector.readLevelData(version);
    await connector.readGeoreference(version);
    expect(await connector.readOutline(version)).toMatchObject({ found: true });
    await connector.readRooms(version);
    // A version with no manifest: the place where a careless client would start a conversion.
    const unconverted = { externalId: IDS.pdfVersion2, project };
    await connector.readManifest(unconverted);
    await connector.readLevelData(unconverted);
    await connector.readOutline(unconverted);

    expect(fake.calls.length).toBeGreaterThan(20);
    // Review L1: no request follows a redirect, whichever host it goes to (the token, the API, the storage).
    expect(fake.calls.filter((c) => c.redirect !== 'error').map((c) => c.url)).toEqual([]);
    expect(new Set(fake.calls.map((c) => c.host)).size).toBe(3);
    const notGet = fake.calls.filter((c) => c.method !== 'GET');
    expect(notGet.map((c) => [c.method, c.url])).toEqual([['POST', AUTODESK_TOKEN_URL]]);
    const form = new URLSearchParams(notGet[0]!.body);
    expect(form.get('scope')).toBe('data:read');
    const claims = JSON.parse(
      Buffer.from(form.get('assertion')!.split('.')[1]!, 'base64url').toString('utf8'),
    ) as { scope: string[] };
    expect(claims.scope).toEqual(['data:read']);
    // No GET carries a body, and none goes to a job address.
    for (const call of fake.calls) {
      if (call.method === 'GET') expect(call.body, call.path).toBeUndefined();
      expect(call.path, call.path).not.toMatch(/\/job\b|\/references\b|\/commands\b|\/storage\b/);
    }
  });
});

describe('what the Forge bucket connector really sends (P2-OSS)', () => {
  const BUCKET = 'synthetic-models';

  it('has only read methods; the translator is a separate object', () => {
    const fake = new OssShapedBuckets({ buckets: [BUCKET] });
    const connector = new AutodeskOssConnector({
      signIn: new AutodeskSignInClient({ serviceAccount: syntheticAccount(), fetch: fake.fetch }),
      buckets: [BUCKET],
      fetch: fake.fetch,
    });
    expect(writeLikeMethods(connector)).toEqual([]);
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(connector)).filter(
      (name) => name !== 'constructor',
    );
    expect(methods.sort()).toEqual(
      [
        ...MODEL_SOURCE_METHODS,
        'listingNotShown',
        'readManifest',
        'readLevelData',
        'readOutline',
        'readVersionDetail',
        'viewableRef',
        'objectRef',
        'listBucket',
        'call',
        'setMaxBudgetWaitMs',
      ].sort(),
    );
  });

  it('runs every read and sends only GETs and data:read token requests, even on a worker client with job scopes', async () => {
    const fake = new OssShapedBuckets({ buckets: [BUCKET] });
    const objectId = fake.put(BUCKET, 'JOB-A/Tower/Tower.rvt', 'tower');
    fake.put(BUCKET, 'JOB-A/Villa.rvt', 'villa');
    fake.put(BUCKET, 'Loose.rvt', 'no job number');
    const connector = new AutodeskOssConnector({
      signIn: new AutodeskSignInClient({
        serviceAccount: syntheticAccount(),
        fetch: fake.fetch,
        jobScopes: TRANSLATE_JOB_SCOPES,
      }),
      buckets: [BUCKET],
      region: 'EMEA',
      fetch: fake.fetch,
    });
    const project = { externalId: `${BUCKET}/JOB-A`, hubExternalId: BUCKET, region: 'EMEA' };
    await connector.health();
    await drain(connector.listProjects());
    await drain(connector.walkFolders(project));
    const [version] = (await connector.listVersions({ externalId: objectId, project })).versions;
    const ref = { externalId: version!.externalId, project };
    await drain(
      (await connector.downloadVersion(ref, { maxBytes: 1000 })) as AsyncIterable<unknown>,
    );
    // Never converted: the place where a careless reader would order a conversion.
    await connector.readManifest(ref);
    await connector.readVersionDetail(ref);
    await connector.readLevelData(ref);
    await connector.readOutline(ref);
    fake.converted(objectId);
    await connector.readManifest(ref);
    await connector.readLevelData(ref);
    connector.viewableRef(ref);

    expect(fake.calls.filter((c) => c.redirect !== 'error').map((c) => c.url)).toEqual([]);
    const notGet = fake.calls.filter((c) => c.method !== 'GET');
    expect(new Set(notGet.map((c) => c.url))).toEqual(new Set([AUTODESK_TOKEN_URL]));
    for (const call of notGet) {
      expect(new URLSearchParams(call.body).get('scope')).toBe('data:read');
    }
    expect(fake.jobs).toEqual([]);
    for (const call of fake.calls) {
      if (call.method === 'GET') expect(call.body, call.path).toBeUndefined();
      expect(call.path, call.path).not.toMatch(/\/job\b|signeds3upload|\/copyto\/|\/references\b/);
    }
  });
});
