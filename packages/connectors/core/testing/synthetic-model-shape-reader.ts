import type { ConnectorCallOptions } from '../src/connector-health.js';
import type { SourceModelProjectRef } from '../src/model-source-connector.js';
import type {
  ModelShapeReader,
  SourceModelBox,
  SourceModelOutline,
  SourceModelOutlineMissing,
  SourceModelShapeRead,
} from '../src/model-shape-reader.js';

/**
 * A shape reader for job tests (P2-48b): it answers what the test gave it for a version, and records every call.
 * No network and no vendor. Everything in it is made up.
 */
export class SyntheticModelShapeReader implements ModelShapeReader {
  private readonly answers = new Map<string, SourceModelShapeRead | Error>();
  /** Every call, in order: the version asked for and its project. */
  readonly calls: { versionExternalId: string; project: SourceModelProjectRef }[] = [];
  /** The read's time limit the shape fill is to use; absent, its default. */
  readTimeoutMs?: number;

  /** An outline (and a box) for one version. */
  setShape(versionExternalId: string, outline: SourceModelOutline, box?: SourceModelBox): void {
    this.answers.set(versionExternalId, {
      found: true,
      outline,
      ...(box ? { box } : {}),
      attempts: 1,
    });
  }

  /** A version that has no outline, for a reason the source states (and maybe a box). */
  setNoOutline(
    versionExternalId: string,
    outlineMissing: SourceModelOutlineMissing,
    box?: SourceModelBox,
  ): void {
    this.answers.set(versionExternalId, {
      found: true,
      outline: null,
      outlineMissing,
      ...(box ? { box } : {}),
      attempts: 1,
    });
  }

  /** The source cannot answer for this version now. */
  setNothing(versionExternalId: string, reason: string): void {
    this.answers.set(versionExternalId, { found: false, reason, attempts: 1 });
  }

  /** The read of this version rejects with `error`. */
  fail(versionExternalId: string, error: Error): void {
    this.answers.set(versionExternalId, error);
  }

  readShape(
    version: { externalId: string; project: SourceModelProjectRef },
    options: ConnectorCallOptions = {},
  ): Promise<SourceModelShapeRead> {
    options.signal?.throwIfAborted();
    this.calls.push({ versionExternalId: version.externalId, project: version.project });
    const answer = this.answers.get(version.externalId);
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(answer ?? { found: false, reason: 'not_exposed', attempts: 0 });
  }
}

const round7 = (n: number): number => Math.round(n * 1e7) / 1e7;

/**
 * The rectangle around a model, as candidate 1 of `05` section 7.2a would place it: `widthM` by `depthM` metres
 * around `center` (longitude, latitude), turned by `angleDeg` (counter-clockwise from east). A GeoJSON Polygon with
 * 7 decimals, counter-clockwise.
 */
export function syntheticBoxOutline(
  center: readonly [number, number],
  widthM: number,
  depthM: number,
  angleDeg = 0,
): { type: 'Polygon'; coordinates: [number, number][][] } {
  const mPerDegLat = 111_195;
  const mPerDegLon = mPerDegLat * Math.cos((center[1] * Math.PI) / 180);
  const a = (angleDeg * Math.PI) / 180;
  const corners: [number, number][] = [
    [-widthM / 2, -depthM / 2],
    [widthM / 2, -depthM / 2],
    [widthM / 2, depthM / 2],
    [-widthM / 2, depthM / 2],
  ].map(([x, y]) => {
    const rx = (x as number) * Math.cos(a) - (y as number) * Math.sin(a);
    const ry = (x as number) * Math.sin(a) + (y as number) * Math.cos(a);
    return [round7(center[0] + rx / mPerDegLon), round7(center[1] + ry / mPerDegLat)];
  });
  return { type: 'Polygon', coordinates: [[...corners, corners[0] as [number, number]]] };
}

/**
 * A ring of `points` positions (the closing one included) on a circle of `radiusM` metres around `center`,
 * counter-clockwise: an outline longer than the limits, to be simplified.
 */
export function syntheticRoundOutline(
  center: readonly [number, number],
  radiusM: number,
  points: number,
): { type: 'Polygon'; coordinates: [number, number][][] } {
  const mPerDegLat = 111_195;
  const mPerDegLon = mPerDegLat * Math.cos((center[1] * Math.PI) / 180);
  const corners: [number, number][] = Array.from({ length: points - 1 }, (_, i) => {
    const t = (2 * Math.PI * i) / (points - 1);
    return [
      round7(center[0] + (radiusM * Math.cos(t)) / mPerDegLon),
      round7(center[1] + (radiusM * Math.sin(t)) / mPerDegLat),
    ];
  });
  return { type: 'Polygon', coordinates: [[...corners, corners[0] as [number, number]]] };
}
