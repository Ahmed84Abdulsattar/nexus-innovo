import type {
  CameraConnector,
  ListCamerasOptions,
  SourceCamera,
  SourceCameraCatalogue,
} from '../src/camera-connector.js';
import type { ConnectorCallOptions, ConnectorHealth } from '../src/connector-health.js';
import type { SyntheticCameraPage } from './fixtures/cameras.js';

/**
 * A scripted `CameraConnector` for tests: no network, no vendor. TEST-ONLY (ADR 0020 decision 15).
 */
export interface SyntheticCameraConnectorOptions {
  /** Default `synthetic_cameras`. */
  sourceSystem?: string;
  cameras?: SourceCamera[];
  /** Overrides of the walk result, to script an incomplete or capped walk. */
  walk?: Partial<Omit<SourceCameraCatalogue, 'cameras'>>;
  health?: Pick<ConnectorHealth, 'ok' | 'code'>;
  now?: () => Date;
}

export class SyntheticCameraConnector implements CameraConnector {
  readonly sourceSystem: string;
  /** How many walks were asked for. */
  walks = 0;
  private cameras: SourceCamera[];
  private walk: Partial<Omit<SourceCameraCatalogue, 'cameras'>>;
  private nextError: Error | undefined;
  private healthAnswer: Pick<ConnectorHealth, 'ok' | 'code'>;
  private readonly now: () => Date;

  constructor(options: SyntheticCameraConnectorOptions = {}) {
    this.sourceSystem = options.sourceSystem ?? 'synthetic_cameras';
    this.cameras = options.cameras ?? [];
    this.walk = options.walk ?? {};
    this.healthAnswer = options.health ?? { ok: true };
    this.now = options.now ?? (() => new Date());
  }

  /** The source's list changed (a camera was added, renamed, went offline or was removed). */
  setCameras(
    cameras: SourceCamera[],
    walk: Partial<Omit<SourceCameraCatalogue, 'cameras'>> = {},
  ): void {
    this.cameras = cameras;
    this.walk = walk;
  }

  /** The next `listCameras` call throws this, once. */
  failNext(error: Error): void {
    this.nextError = error;
  }

  setHealth(health: Pick<ConnectorHealth, 'ok' | 'code'>): void {
    this.healthAnswer = health;
  }

  async listCameras(options: ListCamerasOptions = {}): Promise<SourceCameraCatalogue> {
    options.signal?.throwIfAborted();
    this.walks += 1;
    await Promise.resolve();
    options.signal?.throwIfAborted();
    if (this.nextError) {
      const error = this.nextError;
      this.nextError = undefined;
      throw error;
    }
    return {
      cameras: this.cameras.map((c) => ({
        ...c,
        ...(c.streamRef ? { streamRef: { ...c.streamRef } } : {}),
      })),
      total: this.cameras.length,
      complete: true,
      invalidRows: 0,
      capped: false,
      attempts: 1,
      ...this.walk,
    };
  }

  health(options?: ConnectorCallOptions): Promise<ConnectorHealth> {
    options?.signal?.throwIfAborted();
    return Promise.resolve({ ...this.healthAnswer, checkedAt: this.now() });
  }
}

/**
 * From synthetic list pages to a walk result, as a real connector does inside its own package: labels pass through,
 * a row without an id or a name is dropped and counted, and the address, the account and the stream URL never
 * leave. Complete only when every row was usable and the rows seen equal the reported total.
 */
export function cameraCatalogueFromPages(
  pages: readonly SyntheticCameraPage[],
): SourceCameraCatalogue {
  const cameras = new Map<string, SourceCamera>();
  let invalidRows = 0;
  let total: number | undefined;
  for (const page of pages) {
    total = page.data.total;
    for (const row of page.data.list) {
      if (!row.cameraIndexCode || !row.cameraName) {
        invalidRows += 1;
        continue;
      }
      cameras.set(row.cameraIndexCode, {
        externalId: row.cameraIndexCode,
        name: row.cameraName,
        ...(row.regionIndexCode ? { siteExternalId: row.regionIndexCode } : {}),
        ...(row.status ? { sourceState: row.status } : {}),
        ...(row.recordingEnabled !== undefined ? { canPlayback: row.recordingEnabled } : {}),
        ...(row.recorderIndexCode && row.channelNo
          ? { streamRef: { recorderRef: row.recorderIndexCode, channel: row.channelNo } }
          : {}),
      });
    }
  }
  const complete = invalidRows === 0 && (total === undefined || total === cameras.size);
  return {
    cameras: [...cameras.values()],
    ...(total !== undefined ? { total } : {}),
    complete,
    invalidRows,
    capped: false,
    ...(complete ? {} : { incompleteReason: invalidRows > 0 ? 'invalid_rows' : 'total_mismatch' }),
    // One request per page.
    attempts: pages.length,
  };
}
