import type { ConnectorCallOptions } from '../src/connector-health.js';
import type { SourceModelProjectRef } from '../src/model-source-connector.js';
import type {
  ModelZoneReader,
  SourceModelZone,
  SourceModelZonesRead,
} from '../src/model-zone-reader.js';

/**
 * A room reader for job tests (P2-51): it answers what the test gave it for a version, and records every call.
 * No network and no vendor. Everything in it is made up.
 */
export class SyntheticModelZoneReader implements ModelZoneReader {
  private readonly answers = new Map<string, SourceModelZonesRead | Error>();
  /** Every call, in order: the version asked for and its project. */
  readonly calls: { versionExternalId: string; project: SourceModelProjectRef }[] = [];
  /** The read's time limit the zone sync is to use; absent, its default. */
  readTimeoutMs?: number;

  /** The rooms of one version. `invalidRows`: rows the source would have dropped. */
  setZones(versionExternalId: string, zones: SourceModelZone[], invalidRows = 0): void {
    this.answers.set(versionExternalId, { found: true, zones, invalidRows, attempts: 1 });
  }

  /** The source has no room list for this version. */
  setNothing(versionExternalId: string, reason: string): void {
    this.answers.set(versionExternalId, { found: false, reason, attempts: 1 });
  }

  /** The read of this version rejects with `error`. */
  fail(versionExternalId: string, error: Error): void {
    this.answers.set(versionExternalId, error);
  }

  readZones(
    version: { externalId: string; project: SourceModelProjectRef },
    options: ConnectorCallOptions = {},
  ): Promise<SourceModelZonesRead> {
    options.signal?.throwIfAborted();
    this.calls.push({ versionExternalId: version.externalId, project: version.project });
    const answer = this.answers.get(version.externalId);
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(answer ?? { found: false, reason: 'not_exposed', attempts: 0 });
  }
}

/** `count` rooms spread over the given levels, each with a square outline of its own near (55.2, 25.0). */
export function syntheticRooms(
  count: number,
  levelGuids: readonly string[],
  options: { boundaries?: boolean } = {},
): SourceModelZone[] {
  return Array.from({ length: count }, (_, i): SourceModelZone => {
    const x = Math.round((55.2 + (i % 50) * 0.0001) * 1e7) / 1e7;
    const y = Math.round((25.0 + Math.floor(i / 50) * 0.0001) * 1e7) / 1e7;
    const d = 0.00008;
    const r = (n: number): number => Math.round(n * 1e7) / 1e7;
    return {
      externalId: `room-${i + 1}`,
      name: `Room ${i + 1}`,
      number: `${Math.floor(i / 50) + 1}.${String((i % 50) + 1).padStart(2, '0')}`,
      kind: 'Room',
      levelGuid: levelGuids[i % levelGuids.length] as string,
      ...(options.boundaries === true
        ? {
            boundary: {
              type: 'Polygon',
              coordinates: [
                [
                  [x, y],
                  [r(x + d), y],
                  [r(x + d), r(y + d)],
                  [x, r(y + d)],
                  [x, y],
                ],
              ],
            },
          }
        : {}),
    };
  });
}
