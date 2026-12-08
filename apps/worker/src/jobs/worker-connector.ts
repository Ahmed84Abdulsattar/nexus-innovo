import type {
  ListAssetsOptions,
  ListSitesOptions,
  ReadEventsOptions,
  ReadLatestOptions,
  ReadScope,
  SourceCatalogue,
  SourceConnector,
  SourceEventPage,
  SourceEventWindow,
  SourceReadingBatch,
  SourceSiteCatalogue,
} from '@nexus/connectors-core';
import { sanitizeErrorText } from '@nexus/connectors-core';
import type { CallGroup, DatomsConnectorHandle } from '@nexus/connectors-datoms';
import { z } from 'zod';

export interface ShareLogger {
  warn(message: string): void;
}

/**
 * The connector the worker's jobs use. It builds the DATOMS connector on first use (so creating the
 * application connects to nothing) and keeps `budget.max_share` current (ADR 0005, M4):
 *
 * - `refreshBudgetShare()` runs at the start of every job and reads the setting again;
 * - a valid new value is applied to the running budget tracker;
 * - an invalid later value keeps the LAST VALID share and logs a warning; it never falls back to 1;
 * - with no valid share yet (first read invalid or missing) the job fails closed: nothing is called.
 */
export class WorkerConnector implements SourceConnector {
  readonly sourceSystem = 'datoms';
  private handle: Promise<DatomsConnectorHandle> | undefined;
  private lastValid: number | undefined;

  constructor(
    private readonly readShare: () => Promise<unknown>,
    private readonly create: (share: number) => DatomsConnectorHandle,
    private readonly log: ShareLogger,
    /** Hard upper bound from the environment (DATOMS_MAX_SHARE_CEILING), REQUIRED: 1 only where the worker config says so (prod). */
    private readonly ceiling: number,
    /** Called once per change of a setting that is above the ceiling. Carries numbers and the job name only. */
    private readonly onClamp?: (setting: number, ceiling: number, job: string) => void,
  ) {}
  private lastClamped: number | undefined;

  get currentShare(): number | undefined {
    return this.lastValid;
  }

  /** `job` names the caller (for the clamp metric): `live_poll`, `catalogue_sync`, `asset_state`, `events_sync`. */
  async refreshBudgetShare(job: string): Promise<void> {
    const parsed = z
      .number()
      .gt(0)
      .max(1)
      .safeParse(await this.readShare());
    if (parsed.success) {
      // ADR 0005: the setting can be written through the API login, so the environment ceiling wins.
      const effective = Math.min(parsed.data, this.ceiling);
      if (parsed.data > this.ceiling) {
        if (this.lastClamped !== parsed.data) {
          this.lastClamped = parsed.data;
          this.onClamp?.(parsed.data, this.ceiling, job);
        }
      } else {
        this.lastClamped = undefined;
      }
      this.lastValid = effective;
      if (this.handle) (await this.handle).setMaxShare(effective);
      return;
    }
    if (this.lastValid === undefined) {
      throw new Error('budget.max_share is missing or invalid and there is no earlier valid value');
    }
    this.log.warn(
      `budget.max_share is invalid: keeping the last valid share (${this.lastValid}); fix the setting`,
    );
  }

  private fleetSize = 0;

  /** The number of known assets (the credit unit F follows the fleet). Applied now or when the connector is built. */
  setFleetSize(n: number): void {
    this.fleetSize = n;
    void this.handle?.then((h) => h.setFleetSize(n)).catch(() => undefined);
  }

  /**
   * The budget slow-down in force (1, 2 or 5); 1 before the connector exists. With a group, that group's windows only:
   * the live poll asks for `bulk`, so a busy events quota never slows it (D21-03b security review M4).
   */
  async slowdownFactor(group?: CallGroup): Promise<1 | 2 | 5> {
    return this.handle ? (await this.handle).slowdownFactor(group) : 1;
  }

  private connector(): Promise<DatomsConnectorHandle> {
    if (this.lastValid === undefined) {
      return Promise.reject(new Error('budget share not read yet: call refreshBudgetShare first'));
    }
    const share = this.lastValid;
    // A failed creation is not cached: the next run tries again.
    this.handle ??= Promise.resolve()
      .then(async () => {
        const handle = this.create(share);
        if (this.fleetSize > 0) handle.setFleetSize(this.fleetSize);
        // L3: earlier calls come back from integration.api_call before the first request.
        await handle.restoreBudget();
        return handle;
      })
      .catch((error: unknown) => {
        this.handle = undefined;
        throw new Error(`could not create the DATOMS connector: ${sanitizeErrorText(error)}`);
      });
    return this.handle;
  }

  async listAssets(options?: ListAssetsOptions): Promise<SourceCatalogue> {
    return (await this.connector()).connector.listAssets(options);
  }

  async *readLatest(
    scope: ReadScope,
    options?: ReadLatestOptions,
  ): AsyncGenerator<SourceReadingBatch> {
    yield* (await this.connector()).connector.readLatest(scope, options);
  }

  /**
   * DATOMS Customer Events (ADR 0015) through the SAME handle as every other DATOMS call of the worker: one `DatomsApi`,
   * one budget tracker and one events queue, so the one-at-a-time rule and the events budget hold across jobs
   * (D21-03b security review, carried forward).
   */
  async *readEvents(
    window: SourceEventWindow,
    options?: ReadEventsOptions,
  ): AsyncGenerator<SourceEventPage> {
    const c = (await this.connector()).connector;
    if (!c.readEvents) throw new Error('the DATOMS connector has no events reader');
    yield* c.readEvents(window, options);
  }

  /**
   * The source's site list (D21-06c seam; the catalogue sync uses it from D21-06e). A connector without a site list
   * gives an empty, NOT complete walk, so nothing is ever retired for it.
   */
  async listSites(options?: ListSitesOptions): Promise<SourceSiteCatalogue> {
    const c = (await this.connector()).connector;
    return c.listSites
      ? c.listSites(options)
      : { sites: [], complete: false, invalidRows: 0, capped: false };
  }
}
