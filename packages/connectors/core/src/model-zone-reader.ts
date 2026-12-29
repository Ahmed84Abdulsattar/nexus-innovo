import type { ConnectorCallOptions } from './connector-health.js';
import type { SourceModelProjectRef } from './model-source-connector.js';

/**
 * The rooms and areas of one model version, for the zone sync (P2-51, ADR 0026). READ-ONLY, like the model source:
 * no method writes to the source and none starts a conversion there.
 *
 * A model source that can list rooms implements this next to `ModelSourceConnector`. None does today: the Autodesk
 * connector's `readRooms` makes no request, because the data it may read has no room field (Q506). The worker
 * registers the zone sync only when a reader is provided.
 *
 * No person is carried, and nothing is worked out: every field is as the model gives it or absent.
 */
export interface SourceModelZone {
  /** The room's or area's own id inside the model: stable over versions and renames. */
  externalId: string;
  /** As the model names it. */
  name: string;
  /** The room number, as the model gives it (text: `1.04`, `G-12`). Absent when the model has none. */
  number?: string;
  /** The model's own word for what it is (`Room`, `Area`, a category). Absent when the model has none. */
  kind?: string;
  /** The model's own reference to the level (the level's id inside the model). Absent: the model names no level. */
  levelGuid?: string;
  /**
   * The outline as GeoJSON in WGS 84, when the source can give one. The worker checks it before it stores one
   * (`cleanZoneBoundary` of `@nexus/shared`); anything that is not clean geometry is stored as no boundary.
   */
  boundary?: unknown;
}

export type SourceModelZonesRead =
  | {
      found: true;
      zones: SourceModelZone[];
      /**
       * Rows of the source's answer that were dropped as unusable (count only). When it is not 0 the list may
       * miss a room: the caller then retires nothing from such a list.
       */
      invalidRows: number;
      /** HTTP requests the read took, retries and further pages included. Absent: one. */
      attempts?: number;
    }
  | {
      /** The source has no room list for this version (not converted yet, not exposed). Nothing is changed. */
      found: false;
      /** A short fixed code (`[a-z0-9_]`), for the run's details. */
      reason: string;
      attempts?: number;
    };

export interface ModelZoneReader {
  /**
   * How long one `readZones` may take, in milliseconds, before any wait for the request budget. The reader knows
   * how many requests and pages a read is. Absent: the zone sync's default of 60 s. TO REVIEW when a real reader is
   * wired (Q644): 60 s is a guess, no source has been measured.
   */
  readonly readTimeoutMs?: number;
  /** Every room and area of one version. A model with none answers `found: true` with an empty list. */
  readZones(
    version: { externalId: string; project: SourceModelProjectRef },
    options?: ConnectorCallOptions,
  ): Promise<SourceModelZonesRead>;
}
