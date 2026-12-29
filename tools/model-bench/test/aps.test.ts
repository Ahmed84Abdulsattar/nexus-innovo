import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApsClient,
  ApsError,
  benchBucketKey,
  prepareModel,
  PREPARE_SCOPES,
  readApsCredentials,
  toUrn,
  VIEWER_SCOPE,
} from '../src/lib/aps.js';
import { FAKE_TOKEN, fakeAps } from './fake-aps.js';

const CLIENT_ID = 'test-client-id-AAAA';
const CLIENT_SECRET = 'test-client-secret-ZZZZ-do-not-leak';
const credentials = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
const noSleep = () => Promise.resolve();

let dir: string;
let ifcPath: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'model-bench-aps-'));
  ifcPath = path.join(dir, 'tiny.ifc');
  await writeFile(ifcPath, 'ISO-10303-21;\nEND-ISO-10303-21;\n');
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('route A, the one-time step, against a fake Autodesk', () => {
  it('reads the credentials from the environment and names what is missing, never a value', () => {
    expect(readApsCredentials({ APS_CLIENT_ID: ' a ', APS_CLIENT_SECRET: 'b' })).toEqual({
      clientId: 'a',
      clientSecret: 'b',
    });
    expect(() => readApsCredentials({ APS_CLIENT_ID: 'a' })).toThrow(/APS_CLIENT_SECRET/);
    expect(() => readApsCredentials({})).toThrow(/APS_CLIENT_ID and APS_CLIENT_SECRET/);
  });

  it('uploads once, starts ONE SVF2 conversion, polls the manifest and returns the URN', async () => {
    const fake = fakeAps();
    const client = new ApsClient(credentials, { fetch: fake.fetch });
    // The first read of the manifest (is it converted already?) is a 404; then the job runs.
    const original = fake.fetch;
    let manifestReads = 0;
    fake.fetch = async (url, init) => {
      if (/\/manifest$/.test(url) && (init?.method ?? 'GET') === 'GET') {
        manifestReads += 1;
        if (manifestReads === 2)
          fake.manifests = [
            { status: 'inprogress', progress: '50% complete' },
            { status: 'success', progress: 'complete' },
          ];
      }
      return original(url, init);
    };
    const client2 = new ApsClient(credentials, { fetch: (url, init) => fake.fetch(url, init) });
    void client;

    const steps: string[] = [];
    const result = await prepareModel(client2, {
      filePath: ifcPath,
      modelId: 'tiny',
      region: 'US',
      sleep: noSleep,
      onStep: (step) => steps.push(step),
    });

    expect(result.reused).toBe(false);
    expect(result.format).toBe('svf2');
    expect(Buffer.from(result.urn, 'base64url').toString()).toMatch(
      new RegExp(
        `^urn:adsk\\.objects:os\\.object:${benchBucketKey(CLIENT_ID)}/tiny-[0-9a-f]{16}-v4\\.ifc$`,
      ),
    );
    expect(fake.jobs).toBe(1);
    expect(fake.uploadedBytes).toBe(32);

    const token = fake.requests.find((r) => r.url.endsWith('/authentication/v2/token'));
    expect(token?.headers['authorization']).toBe(
      `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`,
    );
    expect(new URLSearchParams(token?.body ?? '').get('scope')).toBe(PREPARE_SCOPES.join(' '));

    const bucket = fake.requests.find((r) => r.url.endsWith('/oss/v2/buckets'));
    expect(JSON.parse(bucket?.body ?? '{}')).toEqual({
      bucketKey: benchBucketKey(CLIENT_ID),
      policyKey: 'transient',
    });

    const job = fake.requests.find((r) => r.url.endsWith('/designdata/job'));
    expect(JSON.parse(job?.body ?? '{}')).toEqual({
      input: { urn: result.urn },
      output: {
        destination: { region: 'us' },
        // The IFC loader is always named: Autodesk's default is never relied on.
        formats: [{ type: 'svf2', views: ['3d'], advanced: { conversionMethod: 'v4' } }],
      },
    });
    expect(job?.headers['x-ads-force']).toBeUndefined();
    expect(result.conversionMethod).toBe('v4');
    expect(result.forced).toBe(false);
    expect(steps).toContain('conversion started (one SVF2 job, IFC loader "v4")');
  });

  it('sends the secret only to the token address, and no token to the storage host', async () => {
    const fake = fakeAps();
    fake.manifests = [];
    const client = new ApsClient(credentials, {
      fetch: async (url, init) => {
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

    const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
    for (const request of fake.requests) {
      const everything = JSON.stringify(request);
      const isToken = request.url.endsWith('/authentication/v2/token');
      expect(everything.includes(CLIENT_SECRET)).toBe(false);
      expect(everything.includes(basic)).toBe(isToken);
      if (request.url.includes('amazonaws.com'))
        expect(request.headers['authorization']).toBeUndefined();
      expect(request.url.startsWith('https://')).toBe(true);
    }
  });

  it('does not upload or convert again a file that Autodesk has already converted', async () => {
    const fake = fakeAps();
    fake.manifests = [{ status: 'success', progress: 'complete' }];
    const client = new ApsClient(credentials, { fetch: fake.fetch });
    const result = await prepareModel(client, {
      filePath: ifcPath,
      modelId: 'tiny',
      region: 'US',
      sleep: noSleep,
    });
    expect(result.reused).toBe(true);
    expect(fake.jobs).toBe(0);
    expect(fake.uploadedBytes).toBe(0);
  });

  it('waits for a conversion that is already running instead of starting a second one', async () => {
    const fake = fakeAps();
    fake.manifests = [
      { status: 'inprogress', progress: '10%' },
      { status: 'success', progress: 'complete' },
    ];
    const client = new ApsClient(credentials, { fetch: fake.fetch });
    const result = await prepareModel(client, {
      filePath: ifcPath,
      modelId: 'tiny',
      region: 'US',
      sleep: noSleep,
    });
    expect(result.reused).toBe(false);
    expect(fake.jobs).toBe(0);
    expect(fake.uploadedBytes).toBe(0);
  });

  it('accepts a bucket that exists already (409)', async () => {
    const fake = fakeAps();
    fake.bucketExists = true;
    const client = new ApsClient(credentials, { fetch: fake.fetch });
    await expect(client.ensureBucket('US')).resolves.toBeUndefined();
  });

  it('uses the European addresses for the EMEA region', async () => {
    const fake = fakeAps();
    const client = new ApsClient(credentials, { fetch: fake.fetch });
    await client.startConversion('dXJu', 'EMEA', { method: 'modern' });
    await client.manifest('dXJu', 'EMEA');
    await client.ensureBucket('EMEA');
    // One token for the three calls, asked for first.
    expect(fake.requests.shift()?.url).toContain('/authentication/v2/token');
    const urls = fake.requests.map((r) => r.url);
    expect(urls[0]).toContain('/modelderivative/v2/regions/eu/designdata/job');
    expect(urls[1]).toContain('/modelderivative/v2/regions/eu/designdata/dXJu/manifest');
    expect(fake.requests[2]?.headers['x-ads-region']).toBe('EMEA');
    const job = JSON.parse(fake.requests[0]?.body ?? '{}') as {
      output: { destination: { region: string }; formats: { advanced: unknown }[] };
    };
    expect(job.output.destination.region).toBe('emea');
    expect(job.output.formats[0]?.advanced).toEqual({ conversionMethod: 'modern' });
    expect(fake.requests.every((r) => r.headers['authorization'] === `Bearer ${FAKE_TOKEN}`)).toBe(
      true,
    );
  });

  it('reports a failed conversion and a failed step by the step and the status only', async () => {
    const fake = fakeAps();
    fake.manifests = [{ status: 'failed', progress: 'complete' }];
    const client = new ApsClient(credentials, { fetch: fake.fetch });
    // `failed` before the upload means an earlier job failed: the file is uploaded and tried once more (forced).
    await expect(
      prepareModel(client, { filePath: ifcPath, modelId: 'tiny', region: 'US', sleep: noSleep }),
    ).rejects.toThrow('Autodesk: the conversion ended as "failed".');
    expect(fake.jobs).toBe(1);

    const denied = fakeAps();
    denied.failNext = { match: /authentication/, status: 401, body: `bad secret ${CLIENT_SECRET}` };
    const failing = new ApsClient(credentials, { fetch: denied.fetch });
    const error = await failing.token([VIEWER_SCOPE]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApsError);
    expect((error as ApsError).message).toBe('Autodesk: token failed with HTTP 401.');
    expect((error as ApsError).status).toBe(401);
    expect(JSON.stringify(error) + String((error as Error).stack)).not.toContain(CLIENT_SECRET);
  });

  it('does not pass on the cause of a request that could not be sent', async () => {
    const client = new ApsClient(credentials, {
      fetch: () => Promise.reject(new Error(`connect failed for Basic ${CLIENT_SECRET}`)),
    });
    const error = (await client.token([VIEWER_SCOPE]).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe('Autodesk: token failed: the request could not be sent.');
    expect(String(error.stack) + inspect(error, { depth: 5 })).not.toContain(CLIENT_SECRET);
  });

  it('never shows its credentials when printed', () => {
    const client = new ApsClient(credentials, { fetch: fakeAps().fetch });
    const printed =
      inspect(client, { depth: 5, showHidden: true }) +
      JSON.stringify(client) +
      JSON.stringify({ client });
    expect(printed).not.toContain(CLIENT_SECRET);
    expect(printed).not.toContain(CLIENT_ID);
    expect(Object.keys(client)).toEqual([]);
  });

  it('gives the browser a viewables:read token only, and reuses it while it has five minutes left', async () => {
    const fake = fakeAps();
    const client = new ApsClient(credentials, { fetch: fake.fetch });
    let now = 1_000_000;
    const first = await client.viewerToken(() => now);
    expect(first).toEqual({ access_token: FAKE_TOKEN, expires_in: 3599 });
    now += 3000 * 1000;
    const second = await client.viewerToken(() => now);
    expect(second.expires_in).toBe(599);
    now += 400 * 1000; // under five minutes left: a new one
    await client.viewerToken(() => now);

    const tokenCalls = fake.requests.filter((r) => r.url.endsWith('/authentication/v2/token'));
    expect(tokenCalls).toHaveLength(2);
    for (const call of tokenCalls) {
      expect(new URLSearchParams(call.body ?? '').get('scope')).toBe('viewables:read');
    }
  });

  it('keeps the bucket key free of the client id', () => {
    expect(benchBucketKey(CLIENT_ID)).toMatch(/^model-bench-[0-9a-f]{16}$/);
    expect(benchBucketKey(CLIENT_ID)).not.toContain(CLIENT_ID.toLowerCase());
    expect(toUrn('urn:adsk.objects:os.object:b/k.ifc')).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});
