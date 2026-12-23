import type { ConnectorCallOptions, ConnectorHealth } from './connector-health.js';
import type { ReadEventsOptions } from './connector.js';
import type { SourceEventPage, SourceEventWindow } from './types.js';

/**
 * A source of cameras: the list only (ADR 0019, ADR 0020 decision 5). Video never passes through a connector; the
 * browser gets it from the Nexus media gateway.
 */

/**
 * What the media gateway needs to find a camera's stream: which recorder and which channel. A closed type on
 * purpose. **No address, no user name and no password**: the gateway resolves `recorderRef` to an address and an
 * account from its own secrets. Stored in `media.camera.stream_ref`, never sent in a public API answer.
 */
export interface SourceCameraStreamRef {
  /** The source's own reference of the recorder or platform that serves the stream (an id, not an address). */
  recorderRef: string;
  /** The channel of the camera on that recorder, as the source numbers or names it. */
  channel: string;
}

/** One camera as the source lists it. A field the source does not give is absent, never a default. */
export interface SourceCamera {
  externalId: string;
  /** As reported. */
  name: string;
  /** The source's region or site, for linking through `core.project_source`. */
  siteExternalId?: string;
  /** The source's own state label (online, offline ...), exactly as reported. Colours come from the status map. */
  sourceState?: string;
  /** Whether the source says recorded video can be played back. */
  canPlayback?: boolean;
  /** Absent when the source does not say where the stream is: the camera is listed and cannot be opened. */
  streamRef?: SourceCameraStreamRef;
}

/** The result of one camera list walk. Same completeness rules as `SourceSiteCatalogue`. */
export interface SourceCameraCatalogue {
  /** Unique by `externalId`. */
  cameras: SourceCamera[];
  /** The total the source reported; absent when it reported none. */
  total?: number;
  /**
   * True only when the whole list was read, no row was invalid, nothing was capped and the cameras seen equal
   * `total` (when there is one). A camera is counted as missed, and later retired, only after a complete walk.
   */
  complete: boolean;
  /** Rows dropped as invalid (count only). */
  invalidRows: number;
  /** True when the source reported more cameras than the connector accepts, or a page cap was hit. */
  capped: boolean;
  /** Why the walk stopped early, as a short code. For logs and `sync_run.details` only. */
  incompleteReason?: string;
  /** HTTP requests the whole walk took, retries included: count these against a per-run call budget. */
  attempts: number;
}

export type ListCamerasOptions = ConnectorCallOptions;

export interface CameraConnector {
  /** `core.source_system.code`. */
  readonly sourceSystem: string;

  /**
   * One whole walk of the camera list. Each camera carries its `streamRef` as a field; there is no separate call
   * per camera. Errors pass through and are recognised by `name`. `signal` is honoured between and during pages.
   */
  listCameras(options?: ListCamerasOptions): Promise<SourceCameraCatalogue>;

  health(options?: ConnectorCallOptions): Promise<ConnectorHealth>;

  /**
   * The source's own events for its cameras, when it has them. Same contract as `SourceConnector.readEvents`
   * (ADR 0015): stored as reported, no Nexus severity. Optional: no job reads it in phase 2.
   */
  readEvents?(
    window: SourceEventWindow,
    options?: ReadEventsOptions,
  ): AsyncIterable<SourceEventPage>;
}
