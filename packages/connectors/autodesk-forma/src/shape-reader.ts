import type {
  ConnectorCallOptions,
  ModelShapeReader,
  SourceModelOutlineMissing,
  SourceModelProjectRef,
  SourceModelShapeRead,
} from '@nexus/connectors-core';
import type { AutodeskFormaConnector, AutodeskNothingReason } from './connector.js';
import { SourceFileTooLargeError } from './errors.js';
import { placeAutodeskBox } from './shape-transform.js';

/**
 * The real `ModelShapeReader` over the Autodesk connector (P2-48c; Q681, Q760 to Q766). All Autodesk knowledge
 * stays in this package: the worker gets WGS 84 and metres (Q679).
 *
 * OFF UNTIL THE SPIKE (P2-41a) has confirmed `shape-transform.ts`: the worker builds it only when the Autodesk
 * source is configured and `AUTODESK_SHAPE_READER_ENABLED=true` (Q764). Built on synthetic fixtures only.
 *
 * One read per version: the manifest (one GET), then, only for a model with an SVF conversion, the signed address
 * of its `.svf` pack and the pack (two GETs). No job is started, nothing is written, and the level data is not read
 * (Q760). Every request goes through the connector's budgeted path (`AutodeskHttp`, the request budget of its
 * class); a budget refusal (`RequestBudgetExceededError`) and every other error go to the caller, who cuts the step
 * or backs off. `attempts` is the number of HTTP requests, retries included.
 *
 * The bytes are capped by the connector: the manifest at `MAX_JSON_BYTES` (16 MB), the pack at its `maxSvfBytes`
 * (16 MB) through `readCapped`, and the `metadata.json` taken out of it at 4 MB. A read cut by a cap is a definite
 * `outline_not_readable` for that version (Q763).
 */

/** What the reader reads of the connector. The connector itself is one; a test can give another. */
export type AutodeskShapeSource = Pick<AutodeskFormaConnector, 'readManifest' | 'readOutline'>;

export interface AutodeskShapeReaderOptions {
  /**
   * The reader's own time limit for one read, in milliseconds (`ModelShapeReader.readTimeoutMs`). Absent: the
   * shape fill's default of 60 s (Q683, set by the spike's timing).
   */
  readTimeoutMs?: number;
}

/**
 * How each "nothing" of the connector reads (Q681 item 5, checked against `AutodeskNothingReason`, Q760):
 * `wait` is "the source cannot answer for this version yet" (`found: false`, asked again after the back-off);
 * the others are a definite answer with no outline. `readOutline` itself gives only `no_manifest`,
 * `not_converted`, `no_3d_viewable`, `svf2_not_downloadable`, `no_graphics_pack` and `no_bounding_box`;
 * `no_georeference` comes from the placement (`placeAutodeskBox`), and the rest are mapped so that no code of the
 * connector is left without a meaning (the `satisfies` makes a new code a compile error here).
 */
export const AUTODESK_OUTLINE_ANSWERS = {
  no_manifest: 'wait',
  not_converted: 'wait',
  no_georeference: 'no_georeference',
  no_3d_viewable: 'outline_not_readable',
  svf2_not_downloadable: 'outline_not_readable',
  no_graphics_pack: 'outline_not_readable',
  no_bounding_box: 'outline_not_readable',
  no_level_data: 'outline_not_readable',
  not_exposed: 'outline_not_readable',
} as const satisfies Record<AutodeskNothingReason, 'wait' | SourceModelOutlineMissing>;

/** The answer for a "nothing" of the connector. */
export function shapeReadOfNothing(
  reason: AutodeskNothingReason,
  attempts: number,
): SourceModelShapeRead {
  const answer = AUTODESK_OUTLINE_ANSWERS[reason];
  if (answer === 'wait') return { found: false, reason, attempts };
  return { found: true, outline: null, outlineMissing: answer, attempts };
}

class AutodeskShapeReader implements ModelShapeReader {
  readonly readTimeoutMs?: number;

  constructor(
    private readonly source: AutodeskShapeSource,
    options: AutodeskShapeReaderOptions,
  ) {
    if (options.readTimeoutMs !== undefined) this.readTimeoutMs = options.readTimeoutMs;
  }

  async readShape(
    version: { externalId: string; project: SourceModelProjectRef },
    options: ConnectorCallOptions = {},
  ): Promise<SourceModelShapeRead> {
    const { signal } = options;
    signal?.throwIfAborted();
    const call = signal ? { signal } : {};
    let attempts = 0;
    try {
      // The manifest first, so a cut read still counts its requests; `readOutline` does not ask for it again.
      const manifest = await this.source.readManifest(version, call);
      attempts += manifest.attempts;
      const outline = await this.source.readOutline(version, { ...call, manifest });
      attempts += outline.attempts;
      if (!outline.found) return shapeReadOfNothing(outline.reason, attempts);
      const placed = placeAutodeskBox(outline);
      if (!placed.placed) {
        return {
          found: true,
          outline: null,
          outlineMissing: placed.outlineMissing,
          ...(placed.box ? { box: placed.box } : {}),
          attempts,
        };
      }
      return {
        found: true,
        outline: { kind: 'bounding_box', geometry: placed.geometry },
        box: placed.box,
        attempts,
      };
    } catch (error) {
      // An abort is never an answer about the model.
      signal?.throwIfAborted();
      if (error instanceof SourceFileTooLargeError) {
        return {
          found: true,
          outline: null,
          outlineMissing: 'outline_not_readable',
          attempts: attempts + (error.attempts ?? 1),
        };
      }
      throw error;
    }
  }
}

/** The shape reader of the Autodesk connector. Makes no request until `readShape` is called. */
export function createAutodeskShapeReader(
  connector: AutodeskShapeSource,
  options: AutodeskShapeReaderOptions = {},
): ModelShapeReader {
  return new AutodeskShapeReader(connector, options);
}
