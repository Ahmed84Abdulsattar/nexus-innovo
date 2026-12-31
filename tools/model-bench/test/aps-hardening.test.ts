import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApsClient,
  ApsError,
  benchBucketKey,
  exportIfc,
  EXPORT_SCOPES,
  isSignedDownloadAddress,
  prepareModel,
  SIGNED_DOWNLOAD_HOSTS,
  takeApsClient,
  takeApsCredentials,
  withoutApsVariables,
} from '../src/lib/aps.js';
import { fakeAps } from './fake-aps.js';

/**
 * What the review of P2-60 asked of route A's one-time step: nothing waits for ever, a token that ended is asked
 * for again, a large file is uploaded in pages of signed addresses, a failed conversion is replaced, the
 * credentials leave the environment once read. And the RVT to IFC spike, which has only ever met this fake.
 */
const CLIENT_ID = 'test-client-id-AAAA';
const CLIENT_SECRET = 'test-client-secret-ZZZZ-do-not-leak';
const credentials = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
const noSleep = () => Promise.resolve();

let dir: string;
let ifcPath: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'model-bench-aps2-'));
  ifcPath = path.join(dir, 'tiny.ifc');
  await writeFile(ifcPath, 'ISO-10303-21;\nEND-ISO-10303-21;\n');
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('route A, the one-time step, hardened', () => {
  it('gives each IFC loader its own object, so two loaders are two URNs', async () => {
    const urns = new Set<string>();
    for (const method of ['legacy', 'v4'] as const) {
      const fake = fakeAps();
      fake.manifests = [{ status: 'success', progress: 'complete' }];
      const client = new ApsClient(credentials, { fetch: fake.fetch });
      const result = await prepareModel(client, {
        filePath: ifcPath,
        modelId: 'tiny',
        region: 'US',
        method,
        sleep: noSleep,
      });
      expect(result.conversionMethod).toBe(method);
      urns.add(result.urn);
    }
    expect(urns.size).toBe(2);
  });

  it('asks for the signed addresses 25 parts at a time, naming the upload on every later request', async () => {
    const fake = fakeAps();
    const big = path.join(dir, 'big.ifc');
    // 30 parts of 10 bytes and a last one of 5: 31 parts need two requests for addresses.
    await writeFile(big, Buffer.alloc(305, 1));
    const client = new ApsClient(credentials, { fetch: fake.fetch, partBytes: 10 });
    const progress: number[] = [];
    const objectId = await client.upload('big.ifc', big, (fraction) => progress.push(fraction));
    expect(objectId).toBe(`urn:adsk.objects:os.object:${benchBucketKey(CLIENT_ID)}/big.ifc`);
    expect(fake.signedRequests).toEqual([
      { parts: 25, firstPart: 1, uploadKey: null },
      { parts: 6, firstPart: 26, uploadKey: 'upload-key-1' },
    ]);
    expect(fake.uploadedBytes).toBe(305);
    const puts = fake.requests.filter((r) => r.method === 'PUT');
    expect(puts).toHaveLength(31);
    expect(puts[0]?.url).toContain('/part-1?');
    expect(puts[30]?.url).toContain('/part-31?');
    expect(puts[30]?.bodyBytes).toBe(5);
    expect(progress.at(-1)).toBe(1);
    const complete = fake.requests.at(-1);
    expect(complete?.method).toBe('POST');
    expect(JSON.parse(complete?.body ?? '{}')).toEqual({ uploadKey: 'upload-key-1' });
  });

  it('asks for a new token once when Autodesk answers 401, and gives up on a second 401', async () => {
    const fake = fakeAps();
    fake.manifests = [{ status: 'success', progress: 'complete' }];
    const client = new ApsClient(credentials, { fetch: fake.fetch });
    await client.manifest('dXJu', 'US');
    // The token has ended meanwhile (a conversion is polled for longer than a token lives).
    fake.failNext = { match: /\/manifest$/, status: 401 };
    await expect(client.manifest('dXJu', 'US')).resolves.toMatchObject({ status: 'success' });
    expect(fake.requests.filter((r) => r.url.endsWith('/authentication/v2/token'))).toHaveLength(2);

    const refusing = fakeAps();
    const always = new ApsClient(credentials, {
      fetch: (url, init) =>
        /\/manifest$/.test(url)
          ? Promise.resolve(new Response('no', { status: 401 }))
          : refusing.fetch(url, init),
    });
    const error = (await always.manifest('dXJu', 'US').catch((e: unknown) => e)) as ApsError;
    expect(error.message).toBe('Autodesk: manifest failed with HTTP 401.');
    expect(refusing.requests.filter((r) => r.url.endsWith('/token'))).toHaveLength(2);
  });

  it('forces the new conversion after a failed one, and only then', async () => {
    const fake = fakeAps();
    fake.manifests = [{ status: 'failed', progress: 'complete' }];
    const client = new ApsClient(credentials, {
      fetch: async (url, init) => {
        const response = await fake.fetch(url, init);
        if (url.endsWith('/designdata/job'))
          fake.manifests = [{ status: 'success', progress: 'complete' }];
        return response;
      },
    });
    const result = await prepareModel(client, {
      filePath: ifcPath,
      modelId: 'tiny',
      region: 'US',
      sleep: noSleep,
    });
    expect(result.forced).toBe(true);
    expect(fake.jobs).toBe(1);
    const job = fake.requests.find((r) => r.url.endsWith('/designdata/job'));
    expect(job?.headers['x-ads-force']).toBe('true');
  });

  it('ends a call that gets no answer, and says only that it got none', async () => {
    const fake = fakeAps();
    fake.hang = /\/manifest$/;
    const client = new ApsClient(credentials, { fetch: fake.fetch, requestTimeoutMs: 40 });
    const started = Date.now();
    const error = (await client.manifest('dXJu', 'US').catch((e: unknown) => e)) as ApsError;
    expect(error).toBeInstanceOf(ApsError);
    expect(error.message).toBe('Autodesk: manifest got no answer in 0 s.');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('puts a time limit on every call: the token, the bucket, the upload, the job, the manifest', async () => {
    const seen: [string, boolean][] = [];
    const fake = fakeAps();
    const client = new ApsClient(credentials, {
      fetch: async (url, init) => {
        seen.push([url, init?.signal instanceof AbortSignal]);
        const response = await fake.fetch(url, init);
        if (url.endsWith('/designdata/job'))
          fake.manifests = [{ status: 'success', progress: 'complete' }];
        return response;
      },
    });
    await prepareModel(client, {
      filePath: ifcPath,
      modelId: 'tiny',
      region: 'US',
      sleep: noSleep,
    });
    expect(seen.length).toBeGreaterThanOrEqual(7);
    expect(seen.filter(([, limited]) => !limited)).toEqual([]);
  });

  it('takes the credentials out of the environment when it reads them', () => {
    const env: Record<string, string | undefined> = {
      APS_CLIENT_ID: 'a',
      APS_CLIENT_SECRET: 'b',
      APS_SOMETHING_ELSE: 'c',
      aps_lower: 'd',
      PATH: '/bin',
    };
    expect(takeApsCredentials(env)).toEqual({ clientId: 'a', clientSecret: 'b' });
    expect(env).toEqual({ PATH: '/bin' });

    // Also when the pair is not complete: half a secret is not left lying about.
    const half: Record<string, string | undefined> = { APS_CLIENT_SECRET: 'b', HOME: '/h' };
    expect(() => takeApsCredentials(half)).toThrow(/APS_CLIENT_ID/);
    expect(half).toEqual({ HOME: '/h' });
    const none: Record<string, string | undefined> = { APS_CLIENT_ID: 'a' };
    expect(takeApsClient(none)).toBeNull();
    expect(none).toEqual({});
  });

  it('makes an environment for a child process with no APS variable in it', () => {
    expect(
      withoutApsVariables({
        APS_CLIENT_ID: 'a',
        APS_CLIENT_SECRET: 'b',
        Aps_Region: 'x',
        PATH: '/bin',
        EMPTY: undefined,
      }),
    ).toEqual({ PATH: '/bin' });
  });

  it('gives a fresh viewer token when asked, without waiting for the kept one to end', async () => {
    const fake = fakeAps();
    const client = new ApsClient(credentials, { fetch: fake.fetch });
    await client.viewerToken();
    await client.viewerToken();
    expect(fake.requests).toHaveLength(1);
    await client.viewerToken(Date.now, true);
    expect(fake.requests).toHaveLength(2);
  });
});

describe('the RVT to IFC spike (aps:ifc-export), against a fake Autodesk', () => {
  // Built at runtime, so the file holds no long random-looking text for the secret scan (it is a made-up id).
  const URN = Buffer.from('urn:adsk.wipprod:fs.file:vf.abc?version=1').toString('base64url');
  const svf2 = { outputType: 'svf2', status: 'success', progress: 'complete', children: [] };
  const ifcDone = {
    outputType: 'ifc',
    status: 'success',
    progress: 'complete',
    children: [
      {
        role: 'ifc',
        mime: 'application/octet-stream',
        urn: 'urn:adsk.viewing:fs.file:abc/output/model.ifc',
        status: 'success',
      },
    ],
  };

  it('starts ONE export beside what the model has, never forced, waits and downloads the file', async () => {
    const fake = fakeAps();
    fake.derivativeFile = new TextEncoder().encode('ISO-10303-21;\nEND-ISO-10303-21;\n');
    // Forma has converted the model to SVF2 already; there is no IFC yet.
    fake.manifests = [{ status: 'success', progress: 'complete', derivatives: [svf2] }];
    const client = new ApsClient(credentials, {
      fetch: async (url, init) => {
        const response = await fake.fetch(url, init);
        if (url.endsWith('/designdata/job')) {
          fake.manifests = [
            {
              status: 'inprogress',
              progress: '50% complete',
              derivatives: [svf2, { outputType: 'ifc', status: 'inprogress', progress: '50%' }],
            },
            { status: 'success', progress: 'complete', derivatives: [svf2, ifcDone] },
          ];
        }
        return response;
      },
    });
    const destination = path.join(dir, 'exported.ifc');
    const steps: string[] = [];
    const result = await exportIfc(client, {
      urn: URN,
      region: 'EMEA',
      destination,
      exportSettingName: 'IFC2x3 Coordination View 2.0',
      sleep: noSleep,
      onStep: (step) => steps.push(step),
    });

    expect(result.reused).toBe(false);
    expect(result.ifcBytes).toBe(32);
    expect((await readFile(destination, 'utf8')).startsWith('ISO-10303-21;')).toBe(true);
    expect(fake.ifcJobs).toBe(1);
    expect(fake.jobs).toBe(0);

    const job = fake.requests.find((r) => r.url.endsWith('/designdata/job'));
    expect(job?.url).toContain('/modelderivative/v2/regions/eu/');
    // Forcing would delete the SVF2 that Forma made: the header is never sent here.
    expect(job?.headers['x-ads-force']).toBeUndefined();
    expect(JSON.parse(job?.body ?? '{}')).toEqual({
      input: { urn: URN },
      output: {
        destination: { region: 'emea' },
        formats: [{ type: 'ifc', advanced: { exportSettingName: 'IFC2x3 Coordination View 2.0' } }],
      },
    });
    const token = fake.requests.find((r) => r.url.endsWith('/authentication/v2/token'));
    expect(new URLSearchParams(token?.body ?? '').get('scope')).toBe(EXPORT_SCOPES.join(' '));

    const cookies = fake.requests.find((r) => r.url.endsWith('/signedcookies'));
    expect(cookies?.url).toContain(
      encodeURIComponent('urn:adsk.viewing:fs.file:abc/output/model.ifc'),
    );
    // The CDN gets the three cookies and no token.
    const download = fake.requests.find((r) => r.url.startsWith('https://cdn.derivative.'));
    expect(download?.headers['authorization']).toBeUndefined();
    expect(download?.headers['cookie']).toBe(
      'CloudFront-Policy=policy-value; CloudFront-Key-Pair-Id=key-pair; CloudFront-Signature=signature-value',
    );
    expect(steps).toContain('IFC export started (one job)');
    for (const request of fake.requests)
      expect(JSON.stringify(request).includes(CLIENT_SECRET)).toBe(false);
  });

  it('starts no job when the model already has an IFC', async () => {
    const fake = fakeAps();
    fake.derivativeFile = new Uint8Array([1, 2, 3]);
    fake.manifests = [{ status: 'success', progress: 'complete', derivatives: [svf2, ifcDone] }];
    const client = new ApsClient(credentials, { fetch: fake.fetch });
    const result = await exportIfc(client, {
      urn: URN,
      region: 'US',
      destination: path.join(dir, 'again.ifc'),
      sleep: noSleep,
    });
    expect(result).toMatchObject({ reused: true, exportMs: 0, ifcBytes: 3 });
    expect(fake.ifcJobs).toBe(0);
  });

  it('says so when there is no such model, and when the export fails', async () => {
    const missing = fakeAps();
    const client = new ApsClient(credentials, { fetch: missing.fetch });
    await expect(
      exportIfc(client, {
        urn: URN,
        region: 'US',
        destination: path.join(dir, 'x.ifc'),
        sleep: noSleep,
      }),
    ).rejects.toThrow('Autodesk: there is no model with this URN in this region.');
    expect(missing.ifcJobs).toBe(0);

    const failing = fakeAps();
    failing.manifests = [{ status: 'success', progress: 'complete', derivatives: [svf2] }];
    const second = new ApsClient(credentials, {
      fetch: async (url, init) => {
        const response = await failing.fetch(url, init);
        if (url.endsWith('/designdata/job')) {
          failing.manifests = [
            {
              status: 'failed',
              progress: 'complete',
              derivatives: [svf2, { outputType: 'ifc', status: 'failed', progress: 'complete' }],
            },
          ];
        }
        return response;
      },
    });
    await expect(
      exportIfc(second, {
        urn: URN,
        region: 'US',
        destination: path.join(dir, 'y.ifc'),
        sleep: noSleep,
      }),
    ).rejects.toThrow('Autodesk: the IFC export ended as "failed".');
  });
});

describe('the signed-cookie download goes to the Autodesk CDN only (P2-SEC item 9)', () => {
  const URN = Buffer.from('urn:adsk.wipprod:fs.file:vf.abc?version=1').toString('base64url');
  const DERIVATIVE = 'urn:adsk.viewing:fs.file:abc/output/model.ifc';

  it('takes https on the CDN host, on the default port, and nothing else', () => {
    expect(SIGNED_DOWNLOAD_HOSTS).toEqual(['cdn.derivative.autodesk.com']);
    for (const good of [
      'https://cdn.derivative.autodesk.com/fake/output/model.ifc',
      'https://cdn.derivative.autodesk.com:443/a?b=c',
      'https://CDN.Derivative.Autodesk.com/a',
    ])
      expect(isSignedDownloadAddress(good), good).toBe(true);
    for (const bad of [
      'http://cdn.derivative.autodesk.com/a',
      'https://cdn.derivative.autodesk.com:8443/a',
      'https://user:pass@cdn.derivative.autodesk.com/a',
      'https://developer.api.autodesk.com/a',
      'https://cdn.derivative.autodesk.com.example.com/a',
      'https://evil-cdn.derivative.autodesk.com.invalid/a',
      'https://other.autodesk.com/a',
      'https://fake-bucket.s3.amazonaws.com/a',
      'https://52.84.1.1/a',
      'https://[::1]/a',
      'https://127.0.0.1/a',
      'not an address',
      '',
    ])
      expect(isSignedDownloadAddress(bad), bad).toBe(false);
  });

  it('refuses another download host before it sends the cookies anywhere', async () => {
    for (const elsewhere of [
      'https://download.example.invalid/model.ifc',
      'https://52.84.1.1/model.ifc',
      'https://cdn.derivative.autodesk.com:8443/model.ifc',
    ]) {
      const fake = fakeAps();
      fake.downloadUrl = elsewhere;
      const client = new ApsClient(credentials, { fetch: fake.fetch });
      const error = await client
        .downloadDerivative(URN, DERIVATIVE, 'US', path.join(dir, 'refused.ifc'))
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(error, elsewhere).toBeInstanceOf(ApsError);
      expect((error as Error).message).toBe(
        'Autodesk: the download address is not on the Autodesk CDN host.',
      );
      // The host comes from Autodesk's answer, so it is not in the error; and nothing was sent to it.
      expect((error as Error).message.includes(new URL(elsewhere).hostname)).toBe(false);
      expect(fake.requests.some((r) => r.url === elsewhere)).toBe(false);
    }
  });
});
