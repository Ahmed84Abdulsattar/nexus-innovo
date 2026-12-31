/**
 * THE ONE WRITE-LIKE CALL OF THIS PACKAGE (P2-OSS, ADR 0027): the order of a conversion of ONE Forge bucket file,
 * so a model that Innovo uploads is always ready to view. Everything it needs that is not a read lives in this file:
 * the address, the scopes, the header that replaces an earlier conversion, and the body. `test/no-write.test.ts`
 * holds that no other file of the package names them, and that only this file calls `AutodeskHttp.postJson`.
 *
 * What it does at Autodesk: it asks Model Derivative to make the viewer's copy (SVF2, 2D and 3D) of one object. It
 * never writes, moves or deletes an object of a bucket. With `replaceExisting` it sends `x-ads-force: true`, which
 * "deletes the existing manifest and derivatives of the source design before translation": the earlier converted
 * copy of THAT object only, which is stale once the object was written again under its key.
 *
 * https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/jobs/job-POST/ (read 2026-12-30):
 * "Required OAuth Scopes: data:read data:write" (no create scope); "region" header; `x-ads-force`; 200 "the
 * translation job was successfully created and started", 201 "the requested derivative already exists".
 */

import {
  type ConnectorCallOptions,
  type ModelTranslationResult,
  type ModelTranslationState,
  type ModelTranslator,
  type SourceModelProjectRef,
  type StartModelTranslationOptions,
} from '@nexus/connectors-core';
import { AUTODESK_API_ORIGIN, SCOPE_DATA_READ, encodeVersionUrn } from '../endpoints.js';
import { AutodeskRequestError } from '../errors.js';
import type { AutodeskHttp } from '../http.js';
import { isKnownRegion } from '../http.js';
import { MANIFEST_STATE_DONE, type AutodeskManifest } from '../mapping.js';
import { ossObjectIdOfVersion } from './keys.js';

/** The address of the order. */
export const TRANSLATE_JOB_URL = `${AUTODESK_API_ORIGIN}/modelderivative/v2/designdata/job`;

/**
 * The scopes of the order's token, as the reference page names them. The worker's sign-in client is built to allow
 * exactly this set, with the two-legged grant only (`AutodeskSignInClientOptions.jobScopes`).
 */
export const TRANSLATE_JOB_SCOPES: readonly string[] = [SCOPE_DATA_READ, 'data:write'];

/** The output asked for: the viewer's format, with the 2D views and sheets and the 3D views (ADR 0025 decision 4). */
const OUTPUT = { formats: [{ type: 'svf2', views: ['2d', '3d'] }] } as const;

/** The header that drops the earlier converted copy first. */
const FORCE_HEADER = 'x-ads-force';

/** The manifest states of a job that ended without a copy (the manifest page: `failed`, `timeout`). */
const FAILED_STATES = new Set(['failed', 'timeout']);
/** The formats the viewer opens (ADR 0025 decision 4): the one ordered (`svf2`), and the older `svf`. */
const VIEWER_FORMATS: readonly string[] = ['svf2', 'svf'];

/** A read of a version's manifest: the bucket connector's `readManifest` (a GET). */
export type OssManifestRead = (
  version: { externalId: string; project: SourceModelProjectRef },
  options: ConnectorCallOptions,
) => Promise<AutodeskManifest & { attempts: number }>;

/** Where a manifest says the conversion stands. Pure. */
export function translationStateOf(
  manifest: AutodeskManifest,
): Omit<ModelTranslationState, 'attempts'> {
  if (!manifest.exists) return { state: 'none' };
  const sourceState = manifest.state;
  const said = sourceState !== undefined ? { sourceState } : {};
  if (sourceState === MANIFEST_STATE_DONE) {
    return {
      // Ready only when a viewer derivative is itself finished (its own status), not only the manifest (review nit).
      state: (manifest.readyOutputTypes ?? []).some((type) => VIEWER_FORMATS.includes(type))
        ? 'ready'
        : 'missing_format',
      ...said,
    };
  }
  if (sourceState !== undefined && FAILED_STATES.has(sourceState))
    return { state: 'failed', ...said };
  return { state: 'in_progress', ...said };
}

export class AutodeskOssTranslator implements ModelTranslator {
  constructor(
    private readonly http: AutodeskHttp,
    private readonly readManifest: OssManifestRead,
  ) {}

  async translationState(
    version: { externalId: string; project: SourceModelProjectRef },
    options: ConnectorCallOptions = {},
  ): Promise<ModelTranslationState> {
    const manifest = await this.readManifest(version, options);
    return { ...translationStateOf(manifest), attempts: manifest.attempts };
  }

  async startTranslation(
    version: { externalId: string; project: SourceModelProjectRef },
    options: StartModelTranslationOptions = {},
  ): Promise<ModelTranslationResult> {
    options.signal?.throwIfAborted();
    const objectId = ossObjectIdOfVersion(version.externalId);
    // Only a bucket object's version, and only in a region Autodesk lists: nothing is ordered by a guess.
    if (objectId === undefined) throw new RangeError('autodesk: not a bucket file version');
    const region = version.project.region;
    if (region !== undefined && !isKnownRegion(region)) {
      throw new AutodeskRequestError('translate_job', 'region_unknown');
    }
    const answer = await this.http.postJson(
      {
        url: TRANSLATE_JOB_URL,
        body: JSON.stringify({ input: { urn: encodeVersionUrn(objectId) }, output: OUTPUT }),
        scopes: TRANSLATE_JOB_SCOPES,
        ...(options.replaceExisting === true ? { headers: { [FORCE_HEADER]: 'true' } } : {}),
      },
      {
        endpointClass: 'translate_job',
        ...(region !== undefined ? { region } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    return { outcome: answer.status === 201 ? 'exists' : 'accepted', attempts: answer.attempts };
  }

  /** Nothing of the transport: only that this is the translator. */
  toJSON(): { translator: string } {
    return { translator: 'AutodeskOssTranslator' };
  }
}
