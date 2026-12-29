import {
  AUTODESK_SHAPED_AEC_MODEL_DATA,
  AUTODESK_SHAPED_IDS as IDS,
  AUTODESK_SHAPED_MANIFEST,
  AUTODESK_SHAPED_MANIFEST_FAILED,
  AUTODESK_SHAPED_MANIFEST_IN_PROGRESS,
  AUTODESK_SHAPED_MANIFEST_NOT_FOUND,
  type AutodeskManifestNode,
} from '@nexus/connectors-core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTODESK_TOKEN_URL } from '../src/endpoints.js';
import { fakeAutodesk, makeConnector, type FakeAutodesk } from './fake-autodesk.js';

/**
 * P2-40 part 2: the connector against the fixtures of the VIEWER route (the kit's `autodesk-viewer.ts`, which the
 * frontend guide and the mock are written from). Four states of one file version, as Autodesk reports them:
 * converted, still converting, failed, and never converted (no manifest, a 404).
 *
 * In every state the connector only READS. A version that cannot be shown waits: nothing is asked for in another
 * way and no conversion is ordered. The last check of each test, and of the whole file, is what was sent.
 *
 * The fake proves what Nexus asks for and how it reads an answer. It does not prove what Autodesk allows a token to
 * do: that is P2-41a and P2-41b, on real Autodesk.
 */
const project = { externalId: IDS.project1, hubExternalId: IDS.hub, region: 'EMEA' };
const version = { externalId: IDS.rvtVersion3, project };

const kitViewables = (AUTODESK_SHAPED_MANIFEST.derivatives[0]?.children ?? []).filter(
  (node: AutodeskManifestNode) => node.type === 'geometry',
);
const levelDataUrn = (AUTODESK_SHAPED_MANIFEST.derivatives[0]?.children ?? []).find(
  (node: AutodeskManifestNode) => node.role === 'Autodesk.AEC.ModelData',
)?.urn as string;

/** Every fake of this file, so the last test can look at everything that was ever sent. */
const fakes: FakeAutodesk[] = [];
const fakeWith = (manifest?: unknown): FakeAutodesk => {
  const fake = fakeAutodesk({
    ...(manifest !== undefined ? { manifests: { [IDS.rvtVersion3]: manifest } } : {}),
    levelData: { [levelDataUrn]: AUTODESK_SHAPED_AEC_MODEL_DATA },
  });
  fakes.push(fake);
  return fake;
};

/** Only reads: every request is a GET, but the token exchange, which asks for the read scope alone. */
function expectOnlyReads(fake: FakeAutodesk): void {
  for (const call of fake.calls) {
    if (call.method === 'GET') {
      expect(call.body, call.path).toBeUndefined();
      continue;
    }
    expect([call.method, call.url]).toEqual(['POST', AUTODESK_TOKEN_URL]);
    expect(new URLSearchParams(call.body).get('scope')).toBe('data:read');
  }
  // No address of a job, of a write or of an upload, in any form.
  for (const call of fake.calls) {
    expect(call.path, call.path).not.toMatch(
      /\/job\b|\/jobs\b|\/references\b|\/commands\b|\/storage\b|signeds3upload/i,
    );
  }
}

afterEach(() => {
  const fake = fakes.at(-1);
  if (fake) expectOnlyReads(fake);
});

describe('the viewer fixtures through the connector (P2-40 part 2)', () => {
  it('a converted version: the 3D view, the 2D sheets and views by their ids, and the level data', async () => {
    const fake = fakeWith(AUTODESK_SHAPED_MANIFEST);
    const connector = makeConnector(fake);
    const manifest = await connector.readManifest(version);
    expect(manifest).toMatchObject({
      exists: true,
      state: 'success',
      region: AUTODESK_SHAPED_MANIFEST.region,
      outputTypes: ['svf2'],
      invalidRows: 0,
      levelDataUrn,
    });
    // Each viewable once, with the guid, the name, the role and the id of its view or sheet, as reported.
    expect(
      manifest.viewables.map((v) => ({
        guid: v.guid,
        name: v.name,
        role: v.role,
        viewableId: v.viewableId,
      })),
    ).toEqual(
      kitViewables.map((node) => ({
        guid: node.guid,
        name: node.name,
        role: node.role,
        viewableId: node.viewableID,
      })),
    );
    expect(manifest.viewables.filter((v) => v.role === '3d')).toHaveLength(1);
    expect(manifest.viewables.filter((v) => v.role === '2d').length).toBeGreaterThan(2);

    const levels = await connector.readLevelData(version, { manifest });
    expect(levels.found).toBe(true);
    if (!levels.found) throw new Error('no level data');
    // As many levels as the file lists; none is made up and none is dropped.
    expect(levels.levels).toHaveLength(AUTODESK_SHAPED_AEC_MODEL_DATA.levels.length);
    expect(levels.invalidRows).toBe(0);
    // One read of the manifest; the level data came through it.
    expect(fake.apiCalls().filter((c) => c.path.endsWith('/manifest'))).toHaveLength(1);
  });

  it('a version that is still converting: reported as it is, nothing to show, and it waits', async () => {
    const fake = fakeWith(AUTODESK_SHAPED_MANIFEST_IN_PROGRESS);
    const connector = makeConnector(fake);
    expect(await connector.readManifest(version)).toMatchObject({
      exists: true,
      state: 'inprogress',
      viewables: [],
    });
    expect(await connector.readLevelData(version)).toMatchObject({
      found: false,
      reason: 'not_converted',
    });
    expect(await connector.readOutline(version)).toMatchObject({
      found: false,
      reason: 'not_converted',
    });
    expect(fake.apiCalls().map((c) => [c.method, c.path.split('/').at(-1)])).toEqual([
      ['GET', 'manifest'],
      ['GET', 'manifest'],
      ['GET', 'manifest'],
    ]);
  });

  it('a version whose conversion failed: reported as failed, nothing to show, nothing ordered again', async () => {
    const fake = fakeWith(AUTODESK_SHAPED_MANIFEST_FAILED);
    const connector = makeConnector(fake);
    const manifest = await connector.readManifest(version);
    expect(manifest).toMatchObject({ exists: true, state: 'failed', viewables: [] });
    expect(manifest.levelDataUrn).toBeUndefined();
    const levels = await connector.readLevelData(version);
    expect(levels).toMatchObject({ found: false, reason: 'not_converted' });
    const outline = await connector.readOutline(version);
    expect(outline).toMatchObject({ found: false, reason: 'not_converted' });
    // Autodesk's own words about the failure go nowhere: not into what the connector gives back.
    expect(JSON.stringify([manifest, levels, outline])).not.toMatch(
      /SYNTHETIC-CONVERSION-FAILED|the conversion failed/,
    );
    // Three reads of the manifest and nothing else: a failed conversion is not a reason to order one.
    expect(fake.apiCalls().map((c) => [c.method, c.path.split('/').at(-1)])).toEqual([
      ['GET', 'manifest'],
      ['GET', 'manifest'],
      ['GET', 'manifest'],
    ]);
  });

  it('a version with no manifest (404): "not there yet", asked once, and no conversion is ordered', async () => {
    const fake = fakeWith();
    // The kit's 404, as Autodesk shapes it.
    const notFound = (): Response =>
      new Response(JSON.stringify(AUTODESK_SHAPED_MANIFEST_NOT_FOUND.body), {
        status: AUTODESK_SHAPED_MANIFEST_NOT_FOUND.status,
        headers: AUTODESK_SHAPED_MANIFEST_NOT_FOUND.headers,
      });
    for (let i = 0; i < 3; i++) fake.respondOnce((c) => c.path.endsWith('/manifest'), notFound);
    const connector = makeConnector(fake);
    const manifest = await connector.readManifest(version);
    expect(manifest).toMatchObject({
      exists: false,
      viewables: [],
      outputTypes: [],
      attempts: 1,
    });
    expect(manifest.state).toBeUndefined();
    const levels = await connector.readLevelData(version);
    expect(levels).toMatchObject({ found: false, reason: 'no_manifest' });
    const outline = await connector.readOutline(version);
    expect(outline).toMatchObject({ found: false, reason: 'no_manifest' });
    expect(JSON.stringify([manifest, levels, outline])).not.toContain('SYNTHETIC-404');
    // A 404 is an answer, not a failure: it is not sent again, and nothing is started to make a manifest.
    expect(fake.apiCalls().map((c) => [c.method, c.path.split('/').at(-1)])).toEqual([
      ['GET', 'manifest'],
      ['GET', 'manifest'],
      ['GET', 'manifest'],
    ]);
  });

  it('in all four states together, the only request that is not a GET is the token exchange', () => {
    expect(fakes).toHaveLength(4);
    const notGet = fakes.flatMap((fake) => fake.calls).filter((c) => c.method !== 'GET');
    expect(notGet.length).toBeGreaterThanOrEqual(4);
    expect(new Set(notGet.map((c) => `${c.method} ${c.url}`))).toEqual(
      new Set([`POST ${AUTODESK_TOKEN_URL}`]),
    );
  });
});
