import {
  createAutodeskFormaConnector,
  type AutodeskFormaConnector,
} from '@nexus/connectors-autodesk-forma';
import type { ModelSource } from './bim-source-steps.js';

/** Injection token of the worker's Autodesk connector: null when no service account is configured. */
export const AUTODESK_CONNECTOR = Symbol('AUTODESK_CONNECTOR');

/**
 * The worker's Autodesk connector (P2-28, P2-29; Q706), from the five `AUTODESK_*` variables that
 * `config/env.ts` read (`WorkerConfig.autodesk`): null when none is set, so no model source and no job. A value
 * the connector cannot use (a key that is not PEM, not RSA) fails the start-up here, with an error that names the
 * variable and never its value. No request is made here: the first token is asked for with the first read.
 */
export function createWorkerAutodeskConnector(
  autodesk: { env: Readonly<Record<string, string>> } | undefined,
): AutodeskFormaConnector | null {
  return autodesk ? createAutodeskFormaConnector(autodesk.env) : null;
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
