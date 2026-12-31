import {
  AutodeskFormaConnector,
  createAutodeskFormaConnector,
  createAutodeskOssConnector,
  createAutodeskRequestBudget,
  createAutodeskWorkerSignInClient,
  type AutodeskEndpointClass,
  type AutodeskOssConnector,
  type AutodeskSignInClient,
} from '@nexus/connectors-autodesk-forma';
import type { RequestBudget } from '@nexus/connectors-core';
import type { ModelSource } from './bim-source-steps.js';

/** Injection token of the worker's Autodesk connector: null when no service account is configured. */
export const AUTODESK_CONNECTOR = Symbol('AUTODESK_CONNECTOR');
/**
 * Injection token of what the worker's two Autodesk sources share (P2-OSS): ONE sign-in client and ONE request
 * budget. Null when no service account is configured.
 */
export const AUTODESK_SHARED = Symbol('AUTODESK_SHARED');
/** Injection token of the Forge bucket connector (P2-OSS): null without `AUTODESK_OSS_BUCKETS`. */
export const AUTODESK_OSS_CONNECTOR = Symbol('AUTODESK_OSS_CONNECTOR');

/** What the Forma connector and the Forge bucket connector share in one worker process. */
export interface WorkerAutodeskShared {
  /** One client: the token exchange limit is counted once. */
  signIn: AutodeskSignInClient;
  /**
   * One request budget (review M2): the two sources together keep to Nexus's share of each Autodesk limit (Q430,
   * docs/07b section 4), instead of each taking that share. Both jobs set its share from the same setting and keep
   * their counts over a restart (`restore` merges, and skips its own snapshot).
   */
  budget: RequestBudget<AutodeskEndpointClass>;
}

/**
 * The worker's one Autodesk sign-in client and request budget (P2-OSS). With the bucket source configured the
 * client also allows the one write-like scope set, the conversion order's `TRANSLATE_JOB_SCOPES`, with the
 * two-legged grant only (ADR 0027). Null when the five `AUTODESK_*` variables are not set. No request is made here.
 */
export function createWorkerAutodeskShared(
  autodesk: { env: Readonly<Record<string, string>> } | undefined,
  withJobScopes: boolean,
): WorkerAutodeskShared | null {
  if (!autodesk) return null;
  return {
    signIn: createAutodeskWorkerSignInClient(autodesk.env, { withJobScopes }),
    budget: createAutodeskRequestBudget(),
  };
}

/**
 * The worker's Autodesk connector (P2-28, P2-29; Q706), from the five `AUTODESK_*` variables that
 * `config/env.ts` read (`WorkerConfig.autodesk`): null when none is set, so no model source and no job. A value
 * the connector cannot use (a key that is not PEM, not RSA) fails the start-up here, with an error that names the
 * variable and never its value. No request is made here: the first token is asked for with the first read.
 * `shared`: the worker's sign-in client and budget (`createWorkerAutodeskShared`); without it the connector makes
 * its own.
 */
export function createWorkerAutodeskConnector(
  autodesk: { env: Readonly<Record<string, string>> } | undefined,
  shared?: WorkerAutodeskShared | null,
): AutodeskFormaConnector | null {
  if (!autodesk) return null;
  return shared
    ? new AutodeskFormaConnector({ signIn: shared.signIn, budget: shared.budget })
    : createAutodeskFormaConnector(autodesk.env);
}

/**
 * The Forge bucket connector (P2-OSS, ADR 0027): null without `AUTODESK_OSS_BUCKETS` (`WorkerConfig.autodeskOss`) or
 * without the service account (the config refuses buckets without it). The same sign-in client and budget as the
 * Forma connector. No request is made here.
 */
export function createWorkerOssConnector(
  shared: WorkerAutodeskShared | null,
  oss: { buckets: readonly string[]; region?: string } | undefined,
): AutodeskOssConnector | null {
  if (!shared || !oss) return null;
  return createAutodeskOssConnector(shared.signIn, {
    buckets: oss.buckets,
    budget: shared.budget,
    ...(oss.region !== undefined ? { region: oss.region } : {}),
  });
}

/**
 * The model source of `bim-source-sync`: the connector, its request budget (the job sets its share and keeps its
 * counts over a restart) and the budget wait the job sets before every read.
 */
export function autodeskModelSource(connector: AutodeskFormaConnector): ModelSource {
  return {
    connector,
    budget: connector.budget,
    setBudgetWait: (maxWaitMs) => connector.setMaxBudgetWaitMs(maxWaitMs),
  };
}

/**
 * The Forge bucket source of `bim-source-sync` (P2-OSS): like Forma's, and listed and walked at EVERY run
 * (`readEveryRun`): a bucket list is one request per 100 objects, and an upload must show within one run.
 */
export function ossModelSource(connector: AutodeskOssConnector): ModelSource {
  return {
    connector,
    budget: connector.budget,
    setBudgetWait: (maxWaitMs) => connector.setMaxBudgetWaitMs(maxWaitMs),
    readEveryRun: true,
  };
}
