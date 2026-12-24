import { describe, expect, it } from 'vitest';
import type {
  CameraConnector,
  SourceCamera,
  SourceCameraCatalogue,
  SourceCameraStreamRef,
} from '../../src/camera-connector.js';
import {
  SOURCE_SYSTEM_PATTERN,
  abortedSignal,
  extraKeys,
  healthViolations,
  isCount,
  isText,
} from './checks.js';

/**
 * The contract every `CameraConnector` keeps. Above all: a stream reference names a recorder and a channel, and
 * never carries an address, an account or a password (ADR 0019).
 */

export const CAMERA_KEYS = [
  'externalId',
  'name',
  'siteExternalId',
  'sourceState',
  'canPlayback',
  'streamRef',
] as const satisfies readonly (keyof SourceCamera)[];
export const CAMERA_STREAM_REF_KEYS = [
  'recorderRef',
  'channel',
] as const satisfies readonly (keyof SourceCameraStreamRef)[];
export const CAMERA_CATALOGUE_KEYS = [
  'cameras',
  'total',
  'complete',
  'invalidRows',
  'capped',
  'incompleteReason',
  'attempts',
] as const satisfies readonly (keyof SourceCameraCatalogue)[];

/** A URL, a user@host, an IPv4 or IPv6 address, or the word a credential is usually called. */
const ADDRESS_OR_SECRET =
  /:\/\/|@|\b\d{1,3}(\.\d{1,3}){3}\b|(^|[^0-9a-z])([0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}($|[^0-9a-z])|passw|secret|token/i;

/**
 * A host name written with dots (`nvr1.site.example`, `recorder.local`): labels joined by dots, ending in a label
 * of letters. A reference is an id the gateway looks up, never a name the network can resolve. A dotted number
 * such as a channel `1.2` is not caught.
 *
 * TO BE REVISITED WITH REAL VENDOR IDS (P2-17, the Hikvision task, V-12): no vendor's stream ids have been seen
 * yet. If a real id is written with dots and ends in letters (`cam.site.north`), this pattern refuses it wrongly
 * and must be narrowed then, from recorded ids, not loosened by guess.
 */
const DOTTED_HOST = /(^|[^a-z0-9-])([a-z0-9-]+\.)+[a-z]{2,}($|[^a-z0-9-])/i;

export function cameraCatalogueViolations(catalogue: SourceCameraCatalogue): string[] {
  const out: string[] = [];
  const extra = extraKeys(catalogue, CAMERA_CATALOGUE_KEYS);
  if (extra.length > 0) out.push(`catalogue: unknown keys ${extra.join(', ')}`);
  if (typeof catalogue.complete !== 'boolean') out.push('catalogue: complete is not a boolean');
  if (typeof catalogue.capped !== 'boolean') out.push('catalogue: capped is not a boolean');
  if (!isCount(catalogue.invalidRows)) out.push('catalogue: invalidRows is not a count');
  if (!isCount(catalogue.attempts)) out.push('catalogue: attempts is not a count');
  if (catalogue.total !== undefined && !isCount(catalogue.total))
    out.push('catalogue: total is not a count');
  if (!Array.isArray(catalogue.cameras)) return [...out, 'catalogue: cameras is not an array'];

  if (catalogue.complete) {
    if (catalogue.capped) out.push('catalogue: complete although capped');
    if (catalogue.invalidRows > 0) out.push('catalogue: complete although rows were invalid');
    if (catalogue.total !== undefined && catalogue.total !== catalogue.cameras.length) {
      out.push('catalogue: complete although the cameras seen differ from the total');
    }
  }

  const seen = new Set<string>();
  for (const camera of catalogue.cameras) {
    const where = `camera ${String(camera.externalId)}`;
    const extraCamera = extraKeys(camera, CAMERA_KEYS);
    if (extraCamera.length > 0) out.push(`${where}: unknown keys ${extraCamera.join(', ')}`);
    if (!isText(camera.externalId)) out.push(`${where}: externalId is empty`);
    if (seen.has(camera.externalId)) out.push(`${where}: listed twice`);
    seen.add(camera.externalId);
    if (!isText(camera.name)) out.push(`${where}: name is empty`);
    if (camera.siteExternalId !== undefined && !isText(camera.siteExternalId)) {
      out.push(`${where}: siteExternalId is empty (leave it out)`);
    }
    if (camera.sourceState !== undefined && !isText(camera.sourceState)) {
      out.push(`${where}: sourceState is empty (leave it out)`);
    }
    if (camera.canPlayback !== undefined && typeof camera.canPlayback !== 'boolean') {
      out.push(`${where}: canPlayback is not a boolean`);
    }
    if (camera.streamRef !== undefined) {
      const ref = camera.streamRef;
      const extraRef = extraKeys(ref, CAMERA_STREAM_REF_KEYS);
      if (extraRef.length > 0)
        out.push(`${where}: streamRef has unknown keys ${extraRef.join(', ')}`);
      for (const key of CAMERA_STREAM_REF_KEYS) {
        const value = ref[key];
        if (!isText(value)) out.push(`${where}: streamRef.${key} is empty`);
        else if (ADDRESS_OR_SECRET.test(value) || DOTTED_HOST.test(value)) {
          out.push(`${where}: streamRef.${key} looks like an address or a credential`);
        }
      }
    }
  }
  return out;
}

export interface CameraContractSubject {
  connector: CameraConnector;
}

export function describeCameraConnectorContract(
  name: string,
  make: () => CameraContractSubject | Promise<CameraContractSubject>,
): void {
  describe(`CameraConnector contract: ${name}`, () => {
    it('names its source system', async () => {
      const { connector } = await make();
      expect(connector.sourceSystem).toMatch(SOURCE_SYSTEM_PATTERN);
    });

    it('lists cameras that keep the contract, with no address and no credential', async () => {
      const { connector } = await make();
      const catalogue = await connector.listCameras();
      expect(cameraCatalogueViolations(catalogue)).toEqual([]);
      // A contract run that lists nothing proves nothing.
      expect(catalogue.cameras.length).toBeGreaterThan(0);
    });

    it('starts no walk when the signal is already aborted', async () => {
      const { connector } = await make();
      await expect(connector.listCameras({ signal: abortedSignal() })).rejects.toThrow();
    });

    it('answers health with a fixed code, never a message', async () => {
      const { connector } = await make();
      expect(healthViolations(await connector.health())).toEqual([]);
    });
  });
}
