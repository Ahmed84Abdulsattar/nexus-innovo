import {
  AUTODESK_SHAPED_MANIFEST,
  AUTODESK_SHAPED_MANIFEST_FAILED,
  AUTODESK_SHAPED_MANIFEST_IN_PROGRESS,
  OSS_FAKE_JOB_URL,
  OSS_FAKE_TOKEN_URL,
  OssShapedBuckets,
  drain,
  describeModelSourceConnectorContract,
  modelItemPagesViolations,
  modelProjectPagesViolations,
  modelVersionListViolations,
  ossFakeObjectId,
  writeLikeMethods,
} from '@nexus/connectors-core/testing';
import { describe, expect, it } from 'vitest';
import { AutodeskOssConnector } from '../src/oss/connector.js';
import { parseOssBuckets } from '../src/oss/factory.js';
import {
  OSS_KEY_MAX,
  OSS_MODEL_FILE_TYPES,
  OSS_OBJECT_ID_PREFIX,
  ossBuildingNameOf,
  ossObjectIdOfVersion,
  ossTimeMs,
  ossVersionId,
  ossVersionNo,
  parseOssKey,
  splitOssObjectId,
} from '../src/oss/keys.js';
import { TRANSLATE_JOB_SCOPES } from '../src/oss/translate-job.js';
import { AutodeskSignInClient, viewerTokenRequest } from '../src/sign-in.js';
import { AutodeskScopeError } from '../src/errors.js';
import { syntheticAccount } from './fake-autodesk.js';

/**
 * P2-OSS: the Forge bucket source (`autodesk_oss`) against the kit's synthetic buckets (`OssShapedBuckets`). No
 * network, no real Autodesk: every bucket, key and job number is made up.
 */

const BUCKET = 'synthetic-models';
const OTHER = 'synthetic-models-two';

function setUp(options: { withJobScopes?: boolean; buckets?: string[] } = {}): {
  fake: OssShapedBuckets;
  connector: AutodeskOssConnector;
} {
  const fake = new OssShapedBuckets({ buckets: options.buckets ?? [BUCKET] });
  const signIn = new AutodeskSignInClient({
    serviceAccount: syntheticAccount(),
    fetch: fake.fetch,
    budgetShare: 1,
    ...(options.withJobScopes !== false ? { jobScopes: TRANSLATE_JOB_SCOPES } : {}),
  });
  const connector = new AutodeskOssConnector({
    signIn,
    buckets: options.buckets ?? [BUCKET],
    region: 'EMEA',
    fetch: fake.fetch,
    budgetShare: 1,
    sleep: () => Promise.resolve(),
  });
  return { fake, connector };
}

/** A bucket with two job numbers: one with two building folders, one with a model at its top. */
function seeded(): { fake: OssShapedBuckets; connector: AutodeskOssConnector } {
  const kit = setUp();
  kit.fake.put(BUCKET, 'JOB-A/Tower-North/Tower-North.rvt', 'tower north v1');
  kit.fake.put(BUCKET, 'JOB-A/Tower-North/Tower-North-plans.pdf', 'plans');
  kit.fake.put(BUCKET, 'JOB-A/Podium/Podium.rvt', 'podium v1');
  kit.fake.put(BUCKET, 'JOB-B/Villa.rvt', 'villa v1');
  return kit;
}

describe('the key layout (the linker of P2-OSS, keys.ts)', () => {
  it('reads the two forms, and the building name of each', () => {
    expect(parseOssKey('JOB-1/Tower-A/Tower-A.rvt')).toEqual({
      ok: true,
      jobNumber: 'JOB-1',
      folder: 'Tower-A',
      fileName: 'Tower-A.rvt',
      fileType: 'rvt',
    });
    expect(parseOssKey('JOB-1/Villa.RVT')).toEqual({
      ok: true,
      jobNumber: 'JOB-1',
      fileName: 'Villa.RVT',
      fileType: 'rvt',
    });
    expect(ossBuildingNameOf('JOB-1/Tower-A/Tower-A.rvt')).toBe('Tower-A');
    expect(ossBuildingNameOf('JOB-1/Villa.rvt')).toBe('Villa');
    expect(ossBuildingNameOf('JOB-1/no-extension')).toBe('no-extension');
  });

  it('names a reason for every key that does not fit, and guesses nothing', () => {
    expect(parseOssKey('Tower.rvt')).toEqual({ ok: false, reason: 'object_key_no_job_number' });
    for (const bad of [
      'JOB-1/a/b/Tower.rvt',
      'JOB-1//Tower.rvt',
      '/JOB-1/Tower.rvt',
      'JOB-1/Tower/',
      'JOB-1/../Tower.rvt',
      'JOB-1/./Tower.rvt',
    ]) {
      expect(parseOssKey(bad), JSON.stringify(bad)).toEqual({
        ok: false,
        reason: 'object_key_not_in_layout',
      });
      expect(ossBuildingNameOf(bad)).toBeUndefined();
    }
    // Review M3: a key the one-file viewer token cannot name, or too long for the catalogue, is said as such.
    for (const bad of [
      'JOB-1/Tower A/Tower A.rvt',
      ' JOB-1 /Tower.rvt',
      'JOB-1/Tow\u0000er.rvt',
      'JOB-1/Tower%20A.rvt',
      'JOB-1/Tour é.rvt',
      'JOB-1/Tower;A.rvt',
      `JOB-1/${'x'.repeat(OSS_KEY_MAX)}.rvt`,
      '',
    ]) {
      expect(parseOssKey(bad), JSON.stringify(bad)).toEqual({
        ok: false,
        reason: 'object_key_not_scopable',
      });
      expect(ossBuildingNameOf(bad)).toBeUndefined();
    }
    // The longest key read keeps the version id within the catalogue's 500 with the longest bucket key.
    const longest = `JOB-1/${'x'.repeat(OSS_KEY_MAX - 10)}.rvt`;
    expect(parseOssKey(longest).ok).toBe(true);
    expect(
      ossVersionId(ossFakeObjectId('b'.repeat(128), longest), 'a'.repeat(40)).length,
    ).toBeLessThanOrEqual(500);
  });

  it('keeps the job number exactly as written: the worker matches it exactly (Q490)', () => {
    expect(parseOssKey('JOB-1/Tower.rvt')).toMatchObject({ ok: true, jobNumber: 'JOB-1' });
    expect(parseOssKey('job-1/Tower.rvt')).toMatchObject({ ok: true, jobNumber: 'job-1' });
  });

  it('takes IFC as a model too (review L7), and splits an id whose key is URL-encoded (review L6)', () => {
    expect(OSS_MODEL_FILE_TYPES).toEqual(['rvt', 'ifc']);
    expect(parseOssKey('JOB-1/Tower-A/Tower-A.ifc')).toMatchObject({ ok: true, fileType: 'ifc' });
    expect(splitOssObjectId(`${OSS_OBJECT_ID_PREFIX}${BUCKET}/JOB-1%2FVilla.rvt`)).toEqual({
      bucketKey: BUCKET,
      objectKey: 'JOB-1/Villa.rvt',
    });
    expect(splitOssObjectId(`${OSS_OBJECT_ID_PREFIX}${BUCKET}/JOB-1/Villa.rvt`)).toEqual({
      bucketKey: BUCKET,
      objectKey: 'JOB-1/Villa.rvt',
    });
    expect(splitOssObjectId(`${OSS_OBJECT_ID_PREFIX}${BUCKET}/bad%E0%A4%A`)).toBeUndefined();
  });

  it('a version id is the object and its sha1; only that form gives an object back', () => {
    const objectId = ossFakeObjectId(BUCKET, 'JOB-1/Villa.rvt');
    const sha1 = 'a'.repeat(40);
    expect(ossObjectIdOfVersion(ossVersionId(objectId, sha1))).toBe(objectId);
    expect(ossObjectIdOfVersion('urn:adsk.wipprod:fs.file:vf.x?version=3')).toBeUndefined();
    expect(ossObjectIdOfVersion(`${objectId}#nothex`)).toBeUndefined();
    expect(ossObjectIdOfVersion(`urn:other#${sha1}`)).toBeUndefined();
  });

  it('numbers a version by its last change, later is higher, and refuses what it cannot number', () => {
    const early = ossVersionNo(Date.UTC(2026, 0, 1))!;
    const later = ossVersionNo(Date.UTC(2026, 0, 1, 0, 0, 1))!;
    expect(later).toBe(early + 1);
    expect(ossVersionNo(Date.UTC(2019, 0, 1))).toBeUndefined();
    expect(ossVersionNo(Number.NaN)).toBeUndefined();
    expect(ossTimeMs(1_767_225_600_000)).toBe(1_767_225_600_000);
    expect(ossTimeMs(1_767_225_600)).toBe(1_767_225_600_000);
    expect(ossTimeMs('2026-01-01')).toBeUndefined();
  });

  it('reads AUTODESK_OSS_BUCKETS as a comma list, and names a bad entry by its position only', () => {
    expect(parseOssBuckets(' a-bucket , b.bucket,,a-bucket ')).toEqual({
      keys: ['a-bucket', 'b.bucket'],
      invalid: [],
    });
    expect(parseOssBuckets(undefined)).toEqual({ keys: [], invalid: [] });
    expect(parseOssBuckets(' , ')).toEqual({ keys: [], invalid: [] });
    // A space or a semicolon inside an entry is not a separator: the entry is not a bucket key.
    expect(parseOssBuckets('good-bucket,Bad Bucket!,a;b,ab')).toEqual({
      keys: ['good-bucket'],
      invalid: [2, 3, 4],
    });
  });

  it('refuses a bucket key that is not one, and an unknown region', () => {
    const fake = new OssShapedBuckets();
    const signIn = new AutodeskSignInClient({
      serviceAccount: syntheticAccount(),
      fetch: fake.fetch,
    });
    expect(() => new AutodeskOssConnector({ signIn, buckets: [] })).toThrow(RangeError);
    expect(() => new AutodeskOssConnector({ signIn, buckets: ['Has Space'] })).toThrow(RangeError);
    expect(
      () => new AutodeskOssConnector({ signIn, buckets: ['ok-bucket'], region: 'MARS' }),
    ).toThrow(RangeError);
  });
});

describe('the project list: one project per job number of each bucket', () => {
  it('lists the job numbers, with the bucket as the hub and the configured region', async () => {
    const { connector } = seeded();
    const pages = await drain(connector.listProjects());
    expect(modelProjectPagesViolations(pages)).toEqual([]);
    expect(pages.at(-1)).toMatchObject({ last: true, complete: true });
    expect(pages.flatMap((p) => p.projects)).toEqual([
      {
        externalId: `${BUCKET}/JOB-A`,
        hubExternalId: BUCKET,
        hubName: BUCKET,
        name: 'JOB-A',
        region: 'EMEA',
        jobNumber: 'JOB-A',
      },
      {
        externalId: `${BUCKET}/JOB-B`,
        hubExternalId: BUCKET,
        hubName: BUCKET,
        name: 'JOB-B',
        region: 'EMEA',
        jobNumber: 'JOB-B',
      },
    ]);
    expect(connector.listingNotShown()).toEqual([]);
  });

  it('says which keys do not fit and why, never as a project', async () => {
    const { fake, connector } = seeded();
    fake.put(BUCKET, 'Loose.rvt', 'no job number');
    fake.put(BUCKET, 'JOB-C/a/b/Deep.rvt', 'too deep');
    fake.put(BUCKET, 'JOB-A/Podium/Podium-second.rvt', 'two models in one building');
    const pages = await drain(connector.listProjects());
    expect(pages.flatMap((p) => p.projects).map((p) => p.jobNumber)).toEqual(['JOB-A', 'JOB-B']);
    expect([...connector.listingNotShown()].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'JOB-A/Podium/Podium-second.rvt', reason: 'several_models_for_building' },
      { name: 'JOB-A/Podium/Podium.rvt', reason: 'several_models_for_building' },
      { name: 'JOB-C/a/b/Deep.rvt', reason: 'object_key_not_in_layout' },
      { name: 'Loose.rvt', reason: 'object_key_no_job_number' },
    ]);
    // A key that does not fit is not a row the list dropped: the list is still complete.
    expect(pages.at(-1)?.complete).toBe(true);
  });

  it('a Revit and an IFC of one building are several models too (review L7), in a folder or at the job top', async () => {
    const { fake, connector } = seeded();
    fake.put(BUCKET, 'JOB-A/Podium/Podium.ifc', 'the same building as IFC');
    fake.put(BUCKET, 'JOB-B/Villa.ifc', 'the top-level Villa again, as IFC');
    fake.put(BUCKET, 'JOB-B/Annex.ifc', 'one IFC at the top: its own building');
    const pages = await drain(connector.listProjects());
    expect([...connector.listingNotShown()].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'JOB-A/Podium/Podium.ifc', reason: 'several_models_for_building' },
      { name: 'JOB-A/Podium/Podium.rvt', reason: 'several_models_for_building' },
      { name: 'JOB-B/Villa.ifc', reason: 'several_models_for_building' },
      { name: 'JOB-B/Villa.rvt', reason: 'several_models_for_building' },
    ]);
    // Neither file of such a building is walked; the other models are.
    const project = pages.flatMap((p) => p.projects).find((p) => p.jobNumber === 'JOB-B')!;
    const items = (await drain(connector.walkFolders(project))).flatMap((p) => p.items);
    expect(items.filter((item) => item.kind === 'file').map((item) => item.name)).toEqual([
      'Annex.ifc',
    ]);
  });

  it('reads every page of a large bucket, and a bucket it cannot read is said, not dropped', async () => {
    const { fake, connector } = setUp({ buckets: [BUCKET, OTHER] });
    for (let i = 0; i < 230; i += 1)
      fake.put(BUCKET, `JOB-${String(i).padStart(3, '0')}/M.rvt`, `m${i}`);
    fake.respondOnce(
      (c) => c.path.includes(`/buckets/${OTHER}/`),
      () => new Response('{}', { status: 403 }),
    );
    const pages = await drain(connector.listProjects());
    expect(pages.flatMap((p) => p.projects)).toHaveLength(230);
    expect(fake.apiCalls().filter((c) => c.path.includes(`/buckets/${BUCKET}/`))).toHaveLength(3);
    // Only whether a next page exists is read: the next address is never followed, the last key is `startAt`.
    expect(fake.apiCalls().every((c) => c.search.includes('limit=100'))).toBe(true);
    expect(pages.at(-1)?.complete).toBe(false);
    expect(connector.listingNotShown()).toEqual([{ name: OTHER, reason: 'bucket_not_readable' }]);
  });

  it('uses a two-legged token with data:read for the bucket reads ("App only")', async () => {
    const { fake, connector } = seeded();
    await drain(connector.listProjects());
    expect(fake.tokenRequests()).toEqual([{ grant: 'client_credentials', scopes: ['data:read'] }]);
  });
});

describe('the walk of one job number', () => {
  it('gives the job folder, its building folders and their files, with absolute paths', async () => {
    const { connector } = seeded();
    const project = { externalId: `${BUCKET}/JOB-A`, hubExternalId: BUCKET, region: 'EMEA' };
    const pages = await drain(connector.walkFolders(project));
    expect(modelItemPagesViolations(pages)).toEqual([]);
    expect(pages.at(-1)?.complete).toBe(true);
    expect(pages.flatMap((p) => p.items).map((i) => [i.kind, i.path])).toEqual([
      ['folder', 'JOB-A'],
      ['folder', 'JOB-A/Podium'],
      ['folder', 'JOB-A/Tower-North'],
      ['file', 'JOB-A/Podium/Podium.rvt'],
      ['file', 'JOB-A/Tower-North/Tower-North-plans.pdf'],
      ['file', 'JOB-A/Tower-North/Tower-North.rvt'],
    ]);
    const file = pages.flatMap((p) => p.items).find((i) => i.path === 'JOB-A/Podium/Podium.rvt')!;
    expect(file.externalId).toBe(ossFakeObjectId(BUCKET, 'JOB-A/Podium/Podium.rvt'));
    expect(file.fileType).toBe('rvt');
  });

  it('leaves out the models of a building folder that holds several', async () => {
    const { fake, connector } = seeded();
    fake.put(BUCKET, 'JOB-A/Podium/Podium-second.rvt', 'two');
    const project = { externalId: `${BUCKET}/JOB-A`, hubExternalId: BUCKET };
    const paths = (await drain(connector.walkFolders(project)))
      .flatMap((p) => p.items)
      .map((i) => i.path);
    expect(paths).not.toContain('JOB-A/Podium/Podium.rvt');
    expect(paths).not.toContain('JOB-A/Podium/Podium-second.rvt');
    expect(paths).toContain('JOB-A/Tower-North/Tower-North.rvt');
  });
});

describe('versions: an object key with its sha1, size and last change', () => {
  const file = { externalId: ossFakeObjectId(BUCKET, 'JOB-B/Villa.rvt') };
  const project = { externalId: `${BUCKET}/JOB-B`, hubExternalId: BUCKET, region: 'EMEA' };

  it('a new object is one version; a changed object is a new version with a higher number', async () => {
    const { fake, connector } = seeded();
    const first = await connector.listVersions({ ...file, project });
    expect(modelVersionListViolations(first)).toEqual([]);
    expect(first.versions).toEqual([
      {
        externalId: `${file.externalId}#${fake.sha1Of(BUCKET, 'JOB-B/Villa.rvt')}`,
        versionNo: expect.any(Number) as number,
        sourceCreatedAt: expect.any(Date) as Date,
        sizeBytes: 'villa v1'.length,
      },
    ]);
    fake.put(BUCKET, 'JOB-B/Villa.rvt', 'villa v2, changed');
    const second = await connector.listVersions({ ...file, project });
    expect(second.versions[0]!.externalId).not.toBe(first.versions[0]!.externalId);
    expect(second.versions[0]!.versionNo).toBeGreaterThan(first.versions[0]!.versionNo);
    // The same content again is the same version.
    expect((await connector.listVersions({ ...file, project })).versions).toEqual(second.versions);
  });

  it('an answer it cannot number is a skipped row, never a guessed version', async () => {
    const { fake, connector } = seeded();
    fake.respondOnce(
      (c) => c.path.endsWith('/details'),
      () => new Response(JSON.stringify({ sha1: 'b'.repeat(40), size: 3 }), { status: 200 }),
    );
    expect(await connector.listVersions({ ...file, project })).toEqual({
      versions: [],
      skippedInvalid: 1,
      attempts: 1,
    });
  });

  it('reads what Autodesk made of a version on the OBJECT (the viewer urn), in the configured region', async () => {
    const { fake, connector } = seeded();
    fake.converted(file.externalId);
    const version = (await connector.listVersions({ ...file, project })).versions[0]!;
    const ref = { externalId: version.externalId, project };
    const detail = await connector.readVersionDetail(ref);
    expect(detail).toMatchObject({ converted: true, hasLevelData: true, complete: true });
    expect(connector.viewableRef(ref)).toEqual({
      urn: Buffer.from(file.externalId, 'utf8').toString('base64url'),
      region: 'EMEA',
    });
    const manifestCall = fake.apiCalls().find((c) => c.path.endsWith('/manifest'))!;
    expect(manifestCall.headers.region).toBe('EMEA');
    expect(
      connector.viewableRef({ externalId: 'urn:adsk.wipprod:fs.file:vf.x?version=1', project }),
    ).toBeUndefined();
  });
});

describe('the order of a conversion: the one write-like call (ADR 0027)', () => {
  const objectId = ossFakeObjectId(BUCKET, 'JOB-B/Villa.rvt');
  const project = { externalId: `${BUCKET}/JOB-B`, hubExternalId: BUCKET, region: 'EMEA' };

  it('POSTs one job for the object, svf2 2D and 3D, with data:read data:write on a two-legged token', async () => {
    const { fake, connector } = seeded();
    const version = ossVersionId(objectId, fake.sha1Of(BUCKET, 'JOB-B/Villa.rvt'));
    const result = await connector.translator.startTranslation({ externalId: version, project });
    expect(result).toEqual({ outcome: 'accepted', attempts: 1 });
    expect(fake.jobs).toEqual([
      { objectId, force: false, region: 'EMEA', scopes: ['data:read', 'data:write'] },
    ]);
    const post = fake.calls.find((c) => c.url === OSS_FAKE_JOB_URL)!;
    expect(JSON.parse(post.body!)).toEqual({
      input: { urn: Buffer.from(objectId, 'utf8').toString('base64url') },
      output: { formats: [{ type: 'svf2', views: ['2d', '3d'] }] },
    });
    expect(fake.tokenRequests()).toEqual([
      { grant: 'client_credentials', scopes: ['data:read', 'data:write'] },
    ]);
  });

  it('replaces the stale copy of a changed object with x-ads-force, and says when the copy exists', async () => {
    const { fake, connector } = seeded();
    fake.converted(objectId);
    const version = ossVersionId(objectId, fake.sha1Of(BUCKET, 'JOB-B/Villa.rvt'));
    expect(
      await connector.translator.startTranslation({ externalId: version, project }),
    ).toMatchObject({
      outcome: 'exists',
    });
    await connector.translator.startTranslation(
      { externalId: version, project },
      { replaceExisting: true },
    );
    expect(fake.jobs.map((j) => j.force)).toEqual([false, true]);
  });

  it('is sent once: a 5xx or a network failure is not sent again', async () => {
    const { fake, connector } = seeded();
    const version = ossVersionId(objectId, fake.sha1Of(BUCKET, 'JOB-B/Villa.rvt'));
    fake.respondOnce(
      (c) => c.url === OSS_FAKE_JOB_URL,
      () => new Response('', { status: 503 }),
    );
    await expect(
      connector.translator.startTranslation({ externalId: version, project }),
    ).rejects.toMatchObject({ name: 'AutodeskRequestError', code: 'server' });
    expect(fake.calls.filter((c) => c.url === OSS_FAKE_JOB_URL)).toHaveLength(1);
  });

  it('reads where the conversion stands, with a GET of the manifest only', async () => {
    const { fake, connector } = seeded();
    const version = {
      externalId: ossVersionId(objectId, fake.sha1Of(BUCKET, 'JOB-B/Villa.rvt')),
      project,
    };
    expect(await connector.translator.translationState(version)).toEqual({
      state: 'none',
      attempts: 1,
    });
    fake.manifests.set(objectId, AUTODESK_SHAPED_MANIFEST_IN_PROGRESS);
    expect(await connector.translator.translationState(version)).toMatchObject({
      state: 'in_progress',
      sourceState: 'inprogress',
    });
    fake.manifests.set(objectId, AUTODESK_SHAPED_MANIFEST_FAILED);
    expect(await connector.translator.translationState(version)).toMatchObject({
      state: 'failed',
      sourceState: 'failed',
    });
    // An older svf copy opens in the viewer too: ready.
    fake.manifests.set(objectId, {
      ...AUTODESK_SHAPED_MANIFEST,
      derivatives: AUTODESK_SHAPED_MANIFEST.derivatives.map((d) => ({ ...d, outputType: 'svf' })),
    });
    expect(await connector.translator.translationState(version)).toMatchObject({ state: 'ready' });
    // Review nit: the manifest says success, but no viewer derivative succeeded by its own status.
    fake.manifests.set(objectId, {
      ...AUTODESK_SHAPED_MANIFEST,
      derivatives: AUTODESK_SHAPED_MANIFEST.derivatives.map((d) => ({ ...d, status: 'failed' })),
    });
    expect(await connector.translator.translationState(version)).toMatchObject({
      state: 'missing_format',
    });
    // Nor does a thumbnail alone.
    fake.manifests.set(objectId, {
      ...AUTODESK_SHAPED_MANIFEST,
      derivatives: AUTODESK_SHAPED_MANIFEST.derivatives.map((d) => ({
        ...d,
        outputType: 'thumbnail',
      })),
    });
    expect(await connector.translator.translationState(version)).toMatchObject({
      state: 'missing_format',
    });
    fake.converted(objectId);
    expect(await connector.translator.translationState(version)).toMatchObject({ state: 'ready' });
    expect(fake.calls.filter((c) => c.method !== 'GET').map((c) => c.url)).toEqual([
      OSS_FAKE_TOKEN_URL,
    ]);
    expect(fake.jobs).toEqual([]);
  });

  it('refuses a version that is not a bucket object, and orders nothing', async () => {
    const { fake, connector } = seeded();
    await expect(
      connector.translator.startTranslation({
        externalId: 'urn:adsk.wipprod:fs.file:vf.x?version=1',
        project,
      }),
    ).rejects.toThrow(RangeError);
    expect(fake.calls).toEqual([]);
  });

  it('a sign-in client built without the job scopes (the API) can never ask for data:write', async () => {
    const { fake, connector } = setUp({ withJobScopes: false });
    fake.put(BUCKET, 'JOB-B/Villa.rvt', 'villa');
    const version = ossVersionId(objectId, fake.sha1Of(BUCKET, 'JOB-B/Villa.rvt'));
    await expect(
      connector.translator.startTranslation({ externalId: version, project }),
    ).rejects.toThrow(AutodeskScopeError);
    expect(fake.calls).toEqual([]);
    // And the job scopes with the service account's grant are refused even on the worker's client.
    const worker = new AutodeskSignInClient({
      serviceAccount: syntheticAccount(),
      fetch: fake.fetch,
      jobScopes: TRANSLATE_JOB_SCOPES,
    });
    await expect(worker.getToken({ scopes: TRANSLATE_JOB_SCOPES })).rejects.toThrow(
      AutodeskScopeError,
    );
    await expect(worker.getToken({ scopes: ['data:write'], grant: 'two_legged' })).rejects.toThrow(
      AutodeskScopeError,
    );
    // Review L4: the job scopes are pinned: a client cannot be built with any other set.
    for (const jobScopes of [
      ['data:read', 'data:write', 'data:create'],
      ['data:read', 'bucket:create'],
      ['data:read'],
      ['data:write'],
    ]) {
      expect(
        () => new AutodeskSignInClient({ serviceAccount: syntheticAccount(), jobScopes }),
        jobScopes.join(' '),
      ).toThrow(AutodeskScopeError);
    }
    expect(fake.calls.filter((c) => c.url === OSS_FAKE_TOKEN_URL)).toEqual([]);
  });
});

describe('viewer tokens of a bucket version (ADR 0025 decision 7)', () => {
  it('a bucket version always gets the two-legged one-file token of the raw object urn, whatever the choice', () => {
    const objectId = ossFakeObjectId(BUCKET, 'JOB-B/Villa.rvt');
    const version = ossVersionId(objectId, 'c'.repeat(40));
    // Review M3 (Q847): the bucket is the application's; the service account's tokens are not used on it.
    for (const choice of [
      'two_legged_one_file',
      'service_account_one_file',
      'service_account_viewables',
    ] as const) {
      expect(viewerTokenRequest(choice, version), choice).toEqual({
        grant: 'two_legged',
        scopes: [`data:read:${objectId}`],
      });
    }
    // A Forma version id is unchanged.
    expect(
      viewerTokenRequest('service_account_one_file', 'urn:adsk.wipprod:fs.file:vf.x?version=2'),
    ).toEqual({
      grant: 'service_account',
      scopes: ['data:read:urn:adsk.wipprod:fs.file:vf.x?version=2'],
    });
  });

  it('the connector itself has no write-like member', () => {
    const { connector } = seeded();
    expect(writeLikeMethods(connector)).toEqual([]);
  });
});

describeModelSourceConnectorContract('autodesk-oss', () => {
  const { connector } = seeded();
  return { connector };
});
