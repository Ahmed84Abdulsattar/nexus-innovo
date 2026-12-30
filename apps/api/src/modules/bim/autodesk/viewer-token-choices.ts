/**
 * The viewer token choices (ADR 0025 decision 7, Q430), for the start-up check of `AUTODESK_VIEWER_TOKEN_CHOICE` in
 * `config/env.ts` (Q711), and the names of the Autodesk variables, for the redaction of the two secrets in the
 * config (Q795). They live in the connector's sign-in entry, which only this folder may import
 * (packages/config/eslint/boundaries.js), so they are passed on from here and never copied.
 */
import type { ViewerTokenChoice } from '@nexus/connectors-autodesk-forma/sign-in';

export {
  AUTODESK_ENV,
  VIEWER_TOKEN_CHOICES,
  type ViewerTokenChoice,
} from '@nexus/connectors-autodesk-forma/sign-in';

/** The choices that make one token exchange per model version (choices 1 and 2), so they spend the budget (Q430). */
export const ONE_FILE_VIEWER_TOKEN_CHOICES: readonly ViewerTokenChoice[] = [
  'service_account_one_file',
  'two_legged_one_file',
];

/**
 * The most API replicas a one-file choice may run on with the per-replica count (Q780): the API's share (0.5 of
 * Autodesk's 10 exchanges a minute) is 5, and the request budget never gives a replica less than 1 a minute. With
 * more replicas the exchanges need a count the replicas share, which is not built, so the API refuses to start.
 * `apps/api/test/model-host.test.ts` keeps this equal to `10 x API_EXCHANGE_BUDGET_SHARE`.
 */
export const MAX_REPLICAS_WITHOUT_SHARED_COUNT = 5;
