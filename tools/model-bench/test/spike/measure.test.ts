import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTODESK_TOKEN_URL } from '../../../../packages/connectors/autodesk-forma/src/endpoints.js';
import {
  bucketTarget,
  findBuckets,
  findForma,
  formaTarget,
  parseLonLats,
  rankObjects,
  targetOfUrn,
} from '../../src/spike/find.js';
import { measure } from '../../src/spike/measure.js';
import { bucketObjectOf, objectIdOf, readRooms } from '../../src/spike/reads.js';
import { ReadOnlyViolation, createRecorder, kindOf } from '../../src/spike/recorder.js';
import type { SpikeMeasure, SpikeTarget } from '../../src/spike/shared/types.js';
import { tokenVerdict } from '../../src/spike/token-check.js';
import { connectorOver, spikeAccess, twoLeggedSource } from '../../src/spike/tokens.js';
import { ApsClient } from '../../src/lib/aps.js';
import { BUCKET, OBJECT_ID, OTHER_ID, SYNTHETIC_SECRETS, spikeFake, urnOf } from './fake-spike.js';

/**
 * THE SPIKE'S READS AGAINST A FAKE AUTODESK (synthetic fixtures; no request leaves the process): the read-only
 * guard, the bucket listing, the Forma pick, the measure through the Nexus connector's own code, and the pass tests
 * of the browser token.
 */

const target = (): SpikeTarget => ({
  label: 'synthetic',
  source: 'bucket',
  urn: urnOf(OBJECT_ID),
  objectId: OBJECT_ID,
  region: 'US',
  bucket: { bucketKey: BUCKET, objectKey: 'Synthetic-Architecture.rvt' },
  other: { urn: urnOf(OTHER_ID), objectId: OTHER_ID, why: 'test' },
  writtenAt: '2026-12-30T00:00:00.000Z',
});

describe('the read-only network of the spike', () => {
  it('refuses every method but GET, HEAD and the token exchange, before anything is sent', async () => {
    let sent = 0;
    const recorder = createRecorder((async () => {
      sent += 1;
      return new Response('{}');
    }) as typeof fetch);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await expect(
        recorder.fetch('https://developer.api.autodesk.com/oss/v2/buckets', { method }),
      ).rejects.toBeInstanceOf(ReadOnlyViolation);
    }
    await expect(
      recorder.fetch('https://developer.api.autodesk.com/modelderivative/v2/designdata/job', {
        method: 'POST',
      }),
    ).rejects.toBeInstanceOf(ReadOnlyViolation);
    expect(sent).toBe(0);
    await recorder.fetch(AUTODESK_TOKEN_URL, {
      method: 'POST',
      body: 'grant_type=client_credentials',
    });
    await recorder.fetch('https://developer.api.autodesk.com/oss/v2/buckets');
    expect(sent).toBe(2);
    expect(recorder.requests.map((r) => r.kind)).toEqual(['token', 'oss']);
  });

  it('classes the requests without keeping an id', () => {
    expect(
      kindOf(
        'https://developer.api.autodesk.com/modelderivative/v2/designdata/abc/manifest',
        'GET',
      ),
    ).toBe('manifest');
    expect(
      kindOf(
        'https://developer.api.autodesk.com/modelderivative/v2/designdata/abc/manifest/x/signedcookies',
        'GET',
      ),
    ).toBe('derivative_address');
    expect(kindOf('https://cdn.derivative.autodesk.com/derivative/x', 'GET')).toBe(
      'derivative_file',
    );
    expect(
      kindOf(
        'https://developer.api.autodesk.com/modelderivative/v2/designdata/abc/metadata',
        'GET',
      ),
    ).toBe('metadata');
    expect(kindOf('https://developer.api.autodesk.com/project/v1/hubs', 'GET')).toBe(
      'data_management',
    );
  });

  it('reads the object id a URN encodes, and the bucket of an object', () => {
    expect(objectIdOf(urnOf(OBJECT_ID))).toBe(OBJECT_ID);
    expect(objectIdOf(`urn:${urnOf(OBJECT_ID)}`)).toBe(OBJECT_ID);
    expect(objectIdOf('not a urn!')).toBeUndefined();
    expect(bucketObjectOf(OBJECT_ID)).toEqual({
      bucketKey: BUCKET,
      objectKey: 'Synthetic-Architecture.rvt',
    });
    expect(bucketObjectOf('urn:adsk.wipemea:fs.file:vf.x?version=1')).toBeUndefined();
    const typed = targetOfUrn('typed', urnOf(OBJECT_ID), 'EMEA', urnOf(OTHER_ID));
    expect(typed).toMatchObject({
      source: 'bucket',
      objectId: OBJECT_ID,
      region: 'EMEA',
      other: { objectId: OTHER_ID },
    });
    expect(() => targetOfUrn('typed', 'nope!', 'US')).toThrow();
    expect(parseLonLats('55.1,25.2; 54.4,24.5')).toEqual([
      [55.1, 25.2],
      [54.4, 24.5],
    ]);
    expect(() => parseLonLats('200,1')).toThrow();
  });
});

describe('spike:find', () => {
  it('lists the buckets and objects of the application with their translation state, and picks one', async () => {
    const fake = spikeFake();
    const recorder = createRecorder(fake.fetch);
    const access = spikeAccess(SYNTHETIC_SECRETS, recorder.fetch);
    const found = await findBuckets({ fetch: recorder.fetch }, access.twoLegged!, {});
    expect(found.buckets).toEqual([
      {
        bucketKey: BUCKET,
        region: 'US',
        policyKey: 'persistent',
        listStatus: 200,
        truncated: false,
      },
    ]);
    // Both pages of the object list.
    expect(found.objects.map((o) => o.objectKey).sort()).toEqual([
      'Synthetic-Architecture.rvt',
      'Synthetic-Site.ifc',
      'Synthetic-Structure.rvt',
    ]);
    const ranked = rankObjects(found.objects);
    // Translated, with an SVF output (the box is readable), a Revit file.
    expect(ranked[0]?.objectId).toBe(OBJECT_ID);
    expect(ranked[0]?.outputTypes).toEqual(['svf2', 'thumbnail', 'svf']);
    expect(found.objects.find((o) => o.objectKey === 'Synthetic-Site.ifc')?.manifestStatus).toBe(
      404,
    );
    const picked = bucketTarget('synthetic', ranked[0]!, ranked, new Date(0));
    expect(picked).toMatchObject({
      source: 'bucket',
      urn: urnOf(OBJECT_ID),
      other: { objectId: OTHER_ID },
    });
    // Read scopes only, and no request but GET and the token.
    expect(
      fake.scopes.every((scope) =>
        scope.split(' ').every((s) => /^(bucket:read|data:read)$/.test(s)),
      ),
    ).toBe(true);
    expect(
      fake.seen.every((call) => call.method === 'GET' || call.url === AUTODESK_TOKEN_URL),
    ).toBe(true);
  });

  it('lists the Forma hubs and projects and picks the newest Revit version of a project', async () => {
    const fake = spikeFake();
    const recorder = createRecorder(fake.fetch);
    const source = twoLeggedSource(
      new ApsClient(SYNTHETIC_SECRETS.aps!, { fetch: (u, i) => recorder.fetch(u, i) }),
    );
    const connector = connectorOver(source, recorder.fetch);
    const listed = await findForma(connector);
    expect(listed.hubs[0]?.name).toBe('Synthetic hub');
    expect(listed.hubs[0]?.projects.map((p) => p.name)).toContain('Synthetic project one');
    expect(listed.picked).toBeUndefined();
    const forma = await findForma(connector, { project: 'synthetic project one' });
    expect(forma.error).toBeUndefined();
    expect(forma.picked?.path).toMatch(/Synthetic-Architecture\.rvt$/);
    expect(forma.picked?.versionNo).toBe(3);
    const t = formaTarget('forma', forma, new Date(0));
    expect(t?.source).toBe('forma');
    expect(Buffer.from(t!.urn, 'base64url').toString('utf8')).toBe(t!.objectId);
    expect(
      fake.seen.every((call) => call.method === 'GET' || call.url === AUTODESK_TOKEN_URL),
    ).toBe(true);
  });
});

describe('spike:measure on a bucket object, through the Nexus connector', () => {
  let dir: string;
  let result: SpikeMeasure;
  let fake: ReturnType<typeof spikeFake>;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'spike-'));
    fake = spikeFake({ metadata: true });
    const recorder = createRecorder(fake.fetch);
    result = await measure(target(), spikeAccess(SYNTHETIC_SECRETS, recorder.fetch), recorder, {
      rawDir: path.join(dir, 'raw'),
      rooms: { tries: 1, waitMs: 0 },
      person: { locationUnset: true, revitDefaults: [[54.3773, 24.4539]] },
      now: () => new Date(0),
    });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the manifest, the level data and the box as the connector does', () => {
    expect(result.manifest).toMatchObject({ exists: true, state: 'success', viewables3d: 2 });
    expect(result.manifest.levelDataNode).toEqual({
      role: 'Autodesk.AEC.ModelData',
      mime: 'application/json',
    });
    expect(result.levelData.found).toBe(true);
    expect(result.levelData.levels.map((l) => l.name)).toEqual([
      'Level 1',
      'Level 2',
      'Top of Parapet',
      'Roof',
    ]);
    expect(result.levelData.keys).toContain('refPointTransformation');
    expect(result.levelData.linkedDocuments).toBe(0);
    expect(result.svf).toMatchObject({
      found: true,
      distanceUnit: 'foot',
      positionLL84: [55.2708, 25.2048, 0],
    });
    expect(result.svf.metadataKeys).toContain('world bounding box');
    expect(result.placement.placed).toBe(true);
    expect(result.placement.ring).toHaveLength(5);
    expect(result.shapeRead).toMatchObject({ found: true, outlineKind: 'bounding_box' });
    expect(result.sheets.length).toBeGreaterThan(0);
  });

  it('gives a verdict per item, and never a PASS that needs the viewer', () => {
    const v = Object.fromEntries(result.findings.map((f) => [f.id, f.verdict]));
    expect(v).toMatchObject({
      Q432: 'PASS',
      Q502: 'PASS',
      Q505: 'PASS',
      S4: 'PASS',
      S5: 'PASS',
      S9: 'PASS',
    });
    for (const id of ['S1', 'S2', 'S3', 'S7', 'S10']) expect(v[id]).toBe('UNKNOWN');
    // The person said the location was never set, and it is not an unset signature yet.
    expect(v.S6).toBe('FAIL');
    expect(result.suggestions.unsetPositions.map((u) => u.lonLat)).toEqual([
      [55.2708, 25.2048],
      [54.3773, 24.4539],
    ]);
    // A topography category in the object tree is noted for S8.
    expect(result.findings.find((f) => f.id === 'S8')?.evidence.join(' ')).toContain('Topography');
  });

  it('finds room names and no boundary in the metadata (Q506)', () => {
    expect(result.rooms.checked).toBe(true);
    expect(result.rooms.roomLike).toEqual([
      {
        name: 'Rooms',
        count: 2,
        propertyNames: ['Dimensions/Area', 'Dimensions/Perimeter', 'Identity/Number'],
      },
    ]);
    expect(result.rooms.boundaryProperties).toEqual([]);
    expect(result.findings.find((f) => f.id === 'Q506')?.verdict).toBe('FAIL');
  });

  it('counts the requests of each read (Q527)', () => {
    expect(result.calls.perRead['level data (AECModelData.json)']?.requests).toBe(2);
    expect(result.calls.perRead['outline (.svf pack)']?.requests).toBe(2);
    expect(result.calls.byClass.manifest).toBeGreaterThan(0);
  });

  it('passes the one-file token: this model only, and never the source file', () => {
    const oneFile = result.tokenChecks.find((c) => c.choice === 'two_legged_one_file');
    expect(oneFile).toMatchObject({
      thisModel: 200,
      otherModel: 403,
      sourceDownload: 403,
      verdict: 'PASS',
    });
    expect(oneFile?.scopes).toEqual(['data:read:urn:…']);
    const viewables = result.tokenChecks.find((c) => c.choice === 'two_legged_viewables');
    expect(viewables).toMatchObject({
      thisModel: 200,
      otherModel: 200,
      sourceDownload: 403,
      verdict: 'PASS',
    });
  });

  it('writes the raw files, and makes only reads', async () => {
    expect((await readdir(path.join(dir, 'raw'))).sort()).toEqual([
      'AECModelData.json',
      'manifest.json',
      'metadata.json',
    ]);
    expect(
      fake.seen.every((call) => call.method === 'GET' || call.url === AUTODESK_TOKEN_URL),
    ).toBe(true);
    // The signed download address was asked for, never followed.
    expect(fake.seen.some((call) => call.url.includes('never-followed'))).toBe(false);
    expect(JSON.stringify(result)).not.toContain('SYNTHETIC-CLIENT-SECRET');
    expect(JSON.stringify(result)).not.toMatch(/synthetic-token-\d+/);
  });
});

describe('the pass test verdicts (ADR 0025 decision 7)', () => {
  it('fails a one-file token that reads another model, or any token that gets the source', () => {
    expect(
      tokenVerdict('two_legged_one_file', { thisModel: 200, otherModel: 200, sourceDownload: 403 })
        .verdict,
    ).toBe('FAIL');
    expect(
      tokenVerdict('two_legged_viewables', { thisModel: 200, otherModel: 200, sourceDownload: 200 })
        .verdict,
    ).toBe('FAIL');
    expect(
      tokenVerdict('service_account_one_file', {
        thisModel: 401,
        otherModel: 403,
        sourceDownload: 403,
      }).verdict,
    ).toBe('FAIL');
    expect(
      tokenVerdict('two_legged_one_file', { thisModel: 200, otherModel: null, sourceDownload: 403 })
        .verdict,
    ).toBe('UNKNOWN');
  });

  it('reads no room list when the metadata is not there', async () => {
    const fake = spikeFake();
    const recorder = createRecorder(fake.fetch);
    const access = spikeAccess(SYNTHETIC_SECRETS, recorder.fetch);
    const rooms = await readRooms(
      { fetch: recorder.fetch },
      access.twoLegged!,
      urnOf(OBJECT_ID),
      'US',
      { tries: 1, waitMs: 0 },
    );
    expect(rooms).toMatchObject({ checked: false });
  });
});
