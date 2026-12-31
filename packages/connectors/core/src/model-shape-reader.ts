import type { ConnectorCallOptions } from './connector-health.js';
import type { SourceModelProjectRef } from './model-source-connector.js';

/**
 * The light shape of one model version for the maps (P2-48b, ADR 0026; `05` section 7.2a): its outline, placed on
 * the earth by the model's own georeference, and its bounding box heights. READ-ONLY, like the model source: no
 * method writes to the source, none starts a conversion or an export there, and none downloads the model file.
 *
 * A model source that can read an outline implements this next to `ModelSourceConnector`. The Autodesk one is
 * `createAutodeskShapeReader` (P2-48c), built on synthetic fixtures and OFF until the spike P2-41a confirms how it
 * places a building on the earth (Q681, Q761; there are no keys yet, Q527). The job is wired (Q706): the worker's
 * `createBimSourceSyncSteps(connector, { shapeReader })` adds the shape fill right after the model sync only with a
 * reader, and `jobs.module.ts` gives it the Autodesk one only with `AUTODESK_SHAPE_READER_ENABLED=true` (Q678, Q764).
 * Every reader keeps the kit's contract, `describeModelShapeReaderContract` (Q766).
 *
 * THE SOURCE'S KNOWLEDGE STAYS IN THE READER (Q679): turning the model's coordinates and its georeference into WGS
 * 84, and its distance unit into metres, is the reader's work, because only the reader knows the source's fields.
 * The worker gets longitude and latitude and metres, and checks, simplifies and places nothing itself.
 *
 * Nothing is guessed (hard rule 1). With no georeference the reader gives no outline (`no_georeference`); it never
 * places a model by the project's pin, a name or a default location. No person is carried.
 */

/** What an outline is: the building's own plan outline, or the rectangle around the model (approximate). */
export type SourceModelOutlineKind = 'outline' | 'bounding_box';

export interface SourceModelOutline {
  kind: SourceModelOutlineKind;
  /**
   * A GeoJSON `Polygon` or `MultiPolygon` in WGS 84 (longitude, latitude), with only `type` and `coordinates`. The
   * worker checks it before it stores one (`cleanBuildingFootprint` of `@nexus/shared`); anything that is not clean
   * geometry is stored as no outline (`geometry_invalid`).
   */
  geometry: unknown;
}

/**
 * The model's bounding box, up and down only, in METRES in the model's own frame (the frame of its level
 * elevations, when `sharesLevelZero`). The reader converts the source's unit; a box whose unit is not known is not
 * given.
 */
export interface SourceModelBox {
  bottomM: number;
  topM: number;
  /**
   * True only when it is PROVEN that the box and the model's level elevations share one zero (P2-41a). Until then
   * false, and the worker never takes the box's top less a level's elevation as a height.
   */
  sharesLevelZero: boolean;
}

/** Why a version that was read has no outline. The words of `core.building.footprint_missing_reason`. */
export type SourceModelOutlineMissing = 'no_georeference' | 'outline_not_readable';

export type SourceModelShapeRead =
  | {
      /** A definite answer for this version: an outline, or the reason there is none. */
      found: true;
      outline: SourceModelOutline | null;
      /** Set exactly when `outline` is null. */
      outlineMissing?: SourceModelOutlineMissing;
      /** Absent: the version gives no box (or its unit is not known). */
      box?: SourceModelBox;
      /** HTTP requests the read took, retries included. Absent: one. */
      attempts?: number;
    }
  | {
      /**
       * The source cannot answer for this version now (not converted yet, no manifest yet). Nothing is written,
       * and the version is asked again after the back-off.
       */
      found: false;
      /** A short fixed code (`[a-z0-9_]`), for the log. */
      reason: string;
      attempts?: number;
    };

export interface ModelShapeReader {
  /**
   * How long one `readShape` may take, in milliseconds, before any wait for the request budget. Absent: the shape
   * fill's default of 60 s (to review when a real reader is wired, Q683).
   */
  readonly readTimeoutMs?: number;
  /** The outline and the box of one version: one read per version, never per user. */
  readShape(
    version: { externalId: string; project: SourceModelProjectRef },
    options?: ConnectorCallOptions,
  ): Promise<SourceModelShapeRead>;
}
