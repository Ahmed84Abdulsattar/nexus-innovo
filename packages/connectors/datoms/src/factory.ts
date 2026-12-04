import {
  BudgetTracker,
  DEFAULT_FIXTURES,
  DatomsApi,
  DatomsClient,
  InMemoryBudgetStore,
  InMemoryPageSizeStore,
  type BudgetStore,
  type CallGroup,
  type FixtureNames,
  type PageSizeStore,
  type WindowUsage,
  assertLive,
  createFixtureConfig,
  createFixtureFetch,
  loadDatomsConfig,
  type Logger,
} from '@nexus/datoms-client';
import type { SourceConnector } from '@nexus/connectors-core';
import { DatomsConnector } from './connector.js';

export interface CreateDatomsConnectorOptions {
  /** DATOMS_LIVE, DATOMS_BASE_URL, DATOMS_ORG_ID, DATOMS_TOKEN. Only `DATOMS_LIVE=true` reaches DATOMS. */
  env: NodeJS.ProcessEnv;
  /**
   * `budget.max_share` (ADR 0005). REQUIRED: there is no default, so a forgotten share can never mean
   * "use everything". Change it later with `handle.setMaxShare`.
   */
  maxShare: number;
  /**
   * Hard upper bound on the share (ADR 0005, `DATOMS_MAX_SHARE_CEILING`). REQUIRED: the share in use
   * is always `min(maxShare, maxShareCeiling)`, here and in every later `setMaxShare`.
   */
  maxShareCeiling: number;
  /** Where every call is recorded (`integration.api_call`); restored at start. Default: memory only. */
  callStore?: BudgetStore;
  /** Where the learned bulk page size is kept (`integration.cursor`). Default: memory only. */
  pageSizes?: PageSizeStore;
  /** Number of assets in the fleet, for the credit caps. Default 500. */
  fleetSize?: number;
  /**
   * The contract's monthly credit allowance (Q5), a cap over 30 days like the DATOMS windows (times the share),
   * with a warning at 80%. Default: `DATOMS_MONTHLY_CREDIT_ALLOWANCE` from `env` (`parseMonthlyAllowance`). Unset
   * means no monthly bound (DATOMS itself has none since 21 Oct 2026).
   */
  monthlyAllowance?: number;
  log?: Logger;
  /**
   * Fixtures mode only (ignored live): which recorded files answer. Default `DEFAULT_FIXTURES` (the 22-asset
   * list); tests pick the 74-asset recording with `{ assetList: 'assets-list-page1.json' }`.
   */
  fixtures?: Partial<FixtureNames>;
}

export type DatomsMode = 'live' | 'fixtures';

/** `live` only for DATOMS_LIVE=true; everything else is fixtures. */
export function datomsMode(env: NodeJS.ProcessEnv): DatomsMode {
  return env['DATOMS_LIVE'] === 'true' ? 'live' : 'fixtures';
}

export interface DatomsConnectorHandle {
  connector: SourceConnector;
  mode: DatomsMode;
  /** Applies a new `budget.max_share` to the running budget tracker (throws on a value outside (0, 1]); the ceiling still applies. */
  setMaxShare(share: number): void;
  /** The number of known assets, so the credit unit F follows the fleet (M4, info). */
  setFleetSize(n: number): void;
  /** Loads earlier calls from the call store so a restart does not reset the budget windows (L3). */
  restoreBudget(): Promise<void>;
  /**
   * 1, 2 or 5: multiply every poll interval by this (docs/07 section 4 item 3). Without a group, the worst of every
   * budget window; with a group (`events` for the events job, ADR 0015), that group's windows only.
   */
  slowdownFactor(group?: CallGroup): 1 | 2 | 5;
  /** Every budget window with its cap and use (read only; for checks and the health page). */
  usage(): WindowUsage[];
}

/**
 * `DATOMS_MONTHLY_CREDIT_ALLOWANCE` (Q5): blank or absent = unset (no monthly bound); otherwise a finite number
 * above 0, or it throws, so a typo fails at start-up and never silently means "no bound". The message names no value.
 */
export function parseMonthlyAllowance(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(
      'DATOMS_MONTHLY_CREDIT_ALLOWANCE must be a number above 0 (credits per month), or blank for none.',
    );
  }
  return value;
}

/**
 * The worker's only way to get DATOMS: a `SourceConnector`. With `DATOMS_LIVE=true` it talks to
 * DATOMS (and throws if the org id or token is missing); otherwise it answers from `fixtures/`
 * through the same client, budget and mapping code, with no network and no secret.

 * The worker passes DB-backed `callStore` and `pageSizes` (integration.api_call and
 * integration.cursor), so a restart keeps the budget windows and the learned page size.
 */
export function createDatomsConnector(
  options: CreateDatomsConnectorOptions,
): DatomsConnectorHandle {
  // Fail closed: a forgotten ceiling must never mean "no limit" (ADR 0005).
  if (!(options.maxShareCeiling > 0 && options.maxShareCeiling <= 1)) {
    throw new RangeError('maxShareCeiling is required and must be in (0, 1]');
  }
  const live = datomsMode(options.env) === 'live';
  const config = live ? loadDatomsConfig(options.env) : createFixtureConfig();
  if (live) assertLive(config);
  const monthlyAllowance =
    options.monthlyAllowance ??
    parseMonthlyAllowance(options.env['DATOMS_MONTHLY_CREDIT_ALLOWANCE']);
  const callStore = options.callStore ?? new InMemoryBudgetStore();
  const budget = new BudgetTracker({
    fleetSize: options.fleetSize ?? 500,
    maxShare: options.maxShare,
    maxShareCeiling: options.maxShareCeiling,
    ...(monthlyAllowance !== undefined ? { monthlyAllowance } : {}),
  });
  const api = new DatomsApi({
    client: new DatomsClient(
      config,
      live
        ? undefined
        : createFixtureFetch(undefined, { ...DEFAULT_FIXTURES, ...options.fixtures }),
    ),
    budget,
    callStore,
    pageSizes: options.pageSizes ?? new InMemoryPageSizeStore(),
    ...(options.log ? { log: options.log } : {}),
  });
  return {
    connector: new DatomsConnector(api),
    mode: live ? 'live' : 'fixtures',
    setMaxShare: (share) => budget.setMaxShare(share),
    setFleetSize: (n) => budget.setFleetSize(n),
    restoreBudget: () => budget.restore(callStore),
    slowdownFactor: (group?: CallGroup) => api.slowdownFactor(group),
    usage: () => budget.usage(),
  };
}
