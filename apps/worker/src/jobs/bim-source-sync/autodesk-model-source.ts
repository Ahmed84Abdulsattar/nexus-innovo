import {
  AutodeskFormaConnector,
  createAutodeskFormaConnector,
  createAutodeskOssConnector,
  createAutodeskWorkerSignInClient,
  type AutodeskOssConnector,
  type AutodeskSignInClient,
} from '@nexus/connectors-autodesk-forma';
import type { ModelSource } from './bim-source-steps.js';

/** Injection token of the worker's Autodesk connector: null when no service account is configured. */
export const AUTODESK_CONNECTOR = Symbol('AUTODESK_CONNECTOR');
/** Injection token of the worker's ONE Autodesk sign-in client (P2-OSS): null when no service account is configured. */
export const AUTODESK_SIGN_IN = Symbol('AUTODESK_SIGN_IN');
/** Injection token of the Forge bucket connector (P2-OSS): null without `AUTODESK_OSS_BUCKETS`. */
export const AUTODESK_OSS_CONNECTOR = Symbol('AUTODESK_OSS_CONNECTOR');

/**
 * The worker's one Autodesk sign-in client (P2-OSS): the Forma connector and the Forge bucket connector share it, so
 * the token exchange limit is counted once. With the bucket source configured it also allows the one write-like
 * scope set, the conversion order's `TRANSLATE_JOB_SCOPES`, with the two-legged grant only (ADR 0027). Null when the
 * five `AUTODESK_*` variables are not set. No request is made here.
 */
export function createWorkerAutodeskSignIn(
  autodesk: { env: Readonly<Record<string, string>> } | undefined,
  withJobScopes: boolean,
): AutodeskSignInClient | null {
  return autodesk ? createAutodeskWorkerSignInClient(autodesk.env, { withJobScopes }) : null;
}

/**
 * The worker's Autodesk connector (P2-28, P2-29; Q706), from the five `AUTODESK_*` variables that
 * `config/env.ts` read (`WorkerConfig.autodesk`): null when none is set, so no model source and no job. A value
 * the connector cannot use (a key that is not PEM, not RSA) fails the start-up here, with an error that names the
 * variable and never its value. No request is made here: the first token is asked for with the first read.
 * `signIn`: the worker's shared client (`createWorkerAutodeskSignIn`); without it the connector makes its own.
 */
export function createWorkerAutodeskConnector(
  autodesk: { env: Readonly<Record<string, string>> } | undefined,
  signIn?: AutodeskSignInClient | null,
): AutodeskFormaConnector | null {
  if (!autodesk) return null;
  return signIn
    ? new AutodeskFormaConnector({ signIn })
    : createAutodeskFormaConnector(autodesk.env);
}

/**
 * The Forge bucket connector (P2-OSS, ADR 0027): null without `AUTODESK_OSS_BUCKETS` (`WorkerConfig.autodeskOss`) or
 * without the service account (the config refuses buckets without it). No request is made here.
 */
export function createWorkerOssConnector(
  signIn: AutodeskSignInClient | null,
  oss: { buckets: readonly string[]; region?: string } | undefined,
): AutodeskOssConnector | null {
  if (!signIn || !oss) return null;
  return createAutodeskOssConnector(signIn, {
    buckets: oss.buckets,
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
