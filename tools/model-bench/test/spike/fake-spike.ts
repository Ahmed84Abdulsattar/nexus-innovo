import {
  AUTODESK_API_ORIGIN,
  AUTODESK_TOKEN_URL,
} from '../../../../packages/connectors/autodesk-forma/src/endpoints.js';
import {
  SYNTHETIC_LEVEL_DATA,
  SYNTHETIC_MANIFEST,
  SYNTHETIC_MANIFEST_BOTH,
  SYNTHETIC_SVF_METADATA,
  SYNTHETIC_SVF_URN,
} from '../../../../packages/connectors/autodesk-forma/test/fixtures.js';
import {
  fakeAutodesk,
  type FakeAutodesk,
} from '../../../../packages/connectors/autodesk-forma/test/fake-autodesk.js';
import { makeZip } from '../../../../packages/connectors/autodesk-forma/test/zip-builder.js';
import type { SpikeSecrets } from '../../src/spike/tokens.js';

/**
 * A FAKE AUTODESK FOR THE SPIKE'S TESTS: the Nexus connector's own fake (`fake-autodesk.ts`, synthetic fixtures, no
 * network), with what the spike reads beside the connector: the buckets and their objects, the metadata (object
 * tree and properties), and token SCOPES (a one-file token reads its own model only, and no token of the viewer
 * gets a source file's download address). Every id, name and number is invented.
 */

export const BUCKET = 'synthetic-innovo-models';
export const OBJECT_ID = `urn:adsk.objects:os.object:${BUCKET}/Synthetic-Architecture.rvt`;
export const OTHER_ID = `urn:adsk.objects:os.object:${BUCKET}/Synthetic-Structure.rvt`;
export const IFC_ID = `urn:adsk.objects:os.object:${BUCKET}/Synthetic-Site.ifc`;
export const LEVEL_DATA_URN =
  'urn:adsk.viewing:fs.file:c3ludGhldGlj/output/Resource/AECModelData.json';
export const urnOf = (id: string): string => Buffer.from(id, 'utf8').toString('base64url');

export const SYNTHETIC_SECRETS: SpikeSecrets = {
  aps: { clientId: 'SYNTHETIC-CLIENT-ID', clientSecret: 'SYNTHETIC-CLIENT-SECRET-DO-NOT-LOG' },
  apsProblem: null,
  apsNames: 'AUTODESK_*',
  serviceAccountEnv: null,
};

export interface SpikeFake {
  fetch: typeof fetch;
  inner: FakeAutodesk;
  /** Every request: method and address without the query. */
  seen: { method: string; url: string; authorization?: string }[];
  /** The scopes of every token asked for. */
  scopes: string[];
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export function spikeFake(options: { metadata?: boolean } = {}): SpikeFake {
  const pack = makeZip([{ name: 'metadata.json', data: JSON.stringify(SYNTHETIC_SVF_METADATA) }]);
  const inner = fakeAutodesk({
    manifests: { [OBJECT_ID]: SYNTHETIC_MANIFEST_BOTH, [OTHER_ID]: SYNTHETIC_MANIFEST },
    levelData: { [LEVEL_DATA_URN]: SYNTHETIC_LEVEL_DATA },
    derivativeFiles: { [SYNTHETIC_SVF_URN]: pack },
  });
  const seen: SpikeFake['seen'] = [];
  const scopes: string[] = [];
  const scopeOf = new Map<string, string>();
  let tokens = 1000;

  const spikeFetch = (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    const address =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(address);
    const method = (init.method ?? 'GET').toUpperCase();
    const authorization = new Headers(init.headers).get('authorization') ?? undefined;
    seen.push({
      method,
      url: `${url.origin}${url.pathname}`,
      ...(authorization ? { authorization } : {}),
    });

    if (address === AUTODESK_TOKEN_URL && method === 'POST') {
      const scope = new URLSearchParams(String(init.body ?? '')).get('scope') ?? '';
      scopes.push(scope);
      tokens += 1;
      const token = `synthetic-token-${tokens}`;
      scopeOf.set(token, scope);
      return json({ access_token: token, token_type: 'Bearer', expires_in: 3599 });
    }
    if (url.origin === AUTODESK_API_ORIGIN && authorization) {
      const scope = scopeOf.get(authorization.replace(/^Bearer /, '')) ?? '';
      const path = url.pathname;
      const oneFile = /^data:read:(urn:.+)$/.exec(scope)?.[1];
      const viewerOnly = oneFile !== undefined || scope === 'viewables:read';
      if (path.endsWith('/signeds3download') && viewerOnly) return json({ reason: 'scope' }, 403);
      const designdata = /\/designdata\/([^/]+)\//.exec(path)?.[1];
      if (oneFile !== undefined && designdata !== undefined && designdata !== urnOf(oneFile)) {
        return json({ reason: 'scope' }, 403);
      }
      if (path === '/oss/v2/buckets') {
        const region = url.searchParams.get('region');
        return json({
          items: region === 'US' ? [{ bucketKey: BUCKET, policyKey: 'persistent' }] : [],
        });
      }
      if (path === `/oss/v2/buckets/${BUCKET}/objects`) {
        const second = url.searchParams.get('startAt') === 'page-2';
        return json(
          second
            ? {
                items: [
                  {
                    bucketKey: BUCKET,
                    objectKey: 'Synthetic-Site.ifc',
                    objectId: IFC_ID,
                    size: 1_000,
                  },
                ],
              }
            : {
                items: [
                  {
                    bucketKey: BUCKET,
                    objectKey: 'Synthetic-Structure.rvt',
                    objectId: OTHER_ID,
                    size: 200_000_000,
                  },
                  {
                    bucketKey: BUCKET,
                    objectKey: 'Synthetic-Architecture.rvt',
                    objectId: OBJECT_ID,
                    size: 310_000_000,
                  },
                ],
                next: `${AUTODESK_API_ORIGIN}/oss/v2/buckets/${BUCKET}/objects?startAt=page-2&limit=100`,
              },
        );
      }
      if (path.endsWith('/signeds3download')) {
        return json({
          status: 'complete',
          url: 'https://synthetic-bucket.s3.eu-west-1.amazonaws.com/never-followed',
        });
      }
      if (options.metadata && /\/designdata\/[^/]+\/metadata/.test(path)) {
        if (path.endsWith('/metadata')) {
          return json({
            data: {
              type: 'metadata',
              metadata: [{ name: '{3D}', role: '3d', guid: 'syn-meta-3d', isMasterView: true }],
            },
          });
        }
        if (path.endsWith('/properties')) {
          const id = Number(url.searchParams.get('objectid'));
          return json({
            data: {
              type: 'properties',
              collection: [
                {
                  objectid: id,
                  name: `Room ${id}`,
                  properties: {
                    Dimensions: { Area: '20 m^2', Perimeter: '18 m' },
                    Identity: { Number: String(id) },
                  },
                },
              ],
            },
          });
        }
        return json({
          data: {
            type: 'objects',
            objects: [
              {
                objectid: 1,
                name: 'Model',
                objects: [
                  {
                    objectid: 2,
                    name: 'Rooms',
                    objects: [
                      { objectid: 21, name: 'Room 21' },
                      { objectid: 22, name: 'Room 22' },
                    ],
                  },
                  { objectid: 3, name: 'Walls', objects: [{ objectid: 31, name: 'Wall' }] },
                  { objectid: 4, name: 'Topography', objects: [{ objectid: 41, name: 'Surface' }] },
                ],
              },
            ],
          },
        });
      }
    }
    return inner.fetch(input, init);
  }) as typeof fetch;

  return { fetch: spikeFetch, inner, seen, scopes };
}
